use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};

#[derive(Clone)]
struct Clip {
    timeline_start: f64,
    duration: f64,
    source_start: f64,
    source_end: f64,
}

#[derive(Clone, Serialize)]
struct ExportProgress {
    progress: u8,
    processed_seconds: f64,
    total_seconds: f64,
    status: String,
}

fn number(value: Option<&Value>, field: &str) -> Result<f64, String> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("В проекте отсутствует корректное числовое поле «{field}»."))
}

fn output_dimensions(aspect_ratio: &str) -> Result<(u32, u32), String> {
    let parts: Vec<&str> = aspect_ratio.split(':').collect();
    if parts.len() != 2 {
        return Err(format!("Неизвестный формат кадра проекта: {aspect_ratio}"));
    }
    let width_ratio: f64 = parts[0].parse().map_err(|_| "Некорректная ширина кадра.".to_string())?;
    let height_ratio: f64 = parts[1].parse().map_err(|_| "Некорректная высота кадра.".to_string())?;
    if width_ratio <= 0.0 || height_ratio <= 0.0 {
        return Err("Размер кадра проекта должен быть больше нуля.".into());
    }

    let ratio = width_ratio / height_ratio;
    let (width, height) = if ratio < 1.0 {
        ((1920.0 * ratio).round() as u32, 1920)
    } else {
        (1920, (1920.0 / ratio).round() as u32)
    };
    Ok((width.max(2) / 2 * 2, height.max(2) / 2 * 2))
}

fn read_project(path: &str) -> Result<Value, String> {
    let bytes = fs::read(path).map_err(|error| format!("Не удалось прочитать проект: {error}"))?;
    let first = bytes.iter().copied().find(|byte| !byte.is_ascii_whitespace());
    let json_bytes = if first == Some(b'{') || first == Some(b'[') {
        bytes
    } else {
        let mut decoder = flate2::read::ZlibDecoder::new(bytes.as_slice());
        let mut decoded = Vec::new();
        decoder.read_to_end(&mut decoded)
            .map_err(|error| format!("Не удалось распаковать .clipchamp: {error}"))?;
        decoded
    };
    let project: Value = serde_json::from_slice(&json_bytes)
        .map_err(|error| format!("Не удалось прочитать структуру проекта: {error}"))?;
    if project.get("flavor").and_then(Value::as_str) != Some("clipchamp") {
        return Err("Выбранный файл не распознан как проект Clipchamp.".into());
    }
    Ok(project)
}

fn extract_clips(project: &Value) -> Result<(Vec<Clip>, f64, bool, (u32, u32), f64, Option<u64>), String> {
    for key in ["entities", "groups"] {
        let has_entries = project.get(key)
            .and_then(Value::as_object)
            .map(|entries| !entries.is_empty())
            .unwrap_or(false);
        if has_entries {
            return Err("В проекте найдены дополнительные объекты или группы Clipchamp. Их эффекты пока не поддерживаются экспортёром.".into());
        }
    }

    let assets = project.pointer("/assets/byId")
        .and_then(Value::as_object)
        .ok_or_else(|| "В проекте не найдены исходные медиафайлы.".to_string())?;
    if assets.len() != 1 {
        return Err("Пока поддерживается проект с одним исходным видеофайлом.".into());
    }
    let (asset_id, asset) = assets.iter().next().expect("one asset");
    if asset.get("type").and_then(Value::as_str) != Some("video") {
        return Err("Единственный исходный материал проекта должен быть видео.".into());
    }

    let metadata = asset.get("metadata")
        .ok_or_else(|| "В проекте отсутствуют метаданные исходного видео.".to_string())?;
    let media_duration = number(metadata.get("duration"), "assets.metadata.duration")?;
    let expected_source_size = metadata.get("size").and_then(Value::as_u64);
    let streams = metadata.pointer("/raw/streams").and_then(Value::as_array);
    let has_audio = streams.map(|streams| streams.iter().any(|stream| {
        stream.get("codec_type").and_then(Value::as_str) == Some("audio")
    })).unwrap_or(false);

    let tracks = project.pointer("/tracks/byId")
        .and_then(Value::as_object)
        .ok_or_else(|| "В проекте не найдены монтажные дорожки.".to_string())?;
    let visible_tracks: Vec<&Value> = tracks.values()
        .filter(|track| track.get("hidden").and_then(Value::as_bool) != Some(true))
        .collect();
    if visible_tracks.len() != 1
        || visible_tracks[0].get("type").and_then(Value::as_str) != Some("video")
    {
        return Err("Первая версия экспорта поддерживает одну видимую видеодорожку без дополнительных дорожек.".into());
    }

    let items_by_id = project.pointer("/items/byId")
        .and_then(Value::as_object)
        .ok_or_else(|| "В проекте не найдены клипы.".to_string())?;
    let item_ids = visible_tracks[0].get("itemIds")
        .and_then(Value::as_array)
        .ok_or_else(|| "Не удалось прочитать порядок клипов.".to_string())?;

    let mut clips = Vec::with_capacity(item_ids.len());
    for id in item_ids {
        let id = id.as_str().ok_or_else(|| "Некорректный идентификатор клипа.".to_string())?;
        let item = items_by_id.get(id).ok_or_else(|| format!("Не найден клип {id}."))?;
        if item.get("assetId").and_then(Value::as_str) != Some(asset_id.as_str()) {
            return Err("Найден клип, использующий другой исходный медиафайл.".into());
        }
        let transform = item.get("transform")
            .and_then(Value::as_object)
            .ok_or_else(|| "В клипе отсутствуют параметры трансформации.".to_string())?;
        if transform.len() != 1
            || transform.get("strategy").and_then(Value::as_str) != Some("freehand")
        {
            return Err("В одном из клипов используются дополнительные настройки трансформации, которые пока не поддерживаются.".into());
        }
        let speed = number(item.get("speed"), "items.speed")?;
        if (speed - 1.0).abs() > 0.0001 {
            return Err("Пока не поддерживается изменение скорости отдельных клипов.".into());
        }

        let trim = item.get("trim")
            .ok_or_else(|| "В клипе отсутствуют параметры обрезки.".to_string())?;
        let source_start = number(trim.get("from"), "items.trim.from")?;
        let trim_from_end = number(trim.get("to"), "items.trim.to")?;
        let source_end = media_duration - trim_from_end;
        let duration = number(item.get("duration"), "items.duration")?;
        let timeline_start = number(item.get("startTime"), "items.startTime")?;
        if source_start < 0.0 || source_end <= source_start || duration <= 0.0 {
            return Err("В проекте обнаружен некорректный диапазон одного из клипов.".into());
        }
        if (source_end - source_start - duration).abs() > 0.1 {
            return Err("Параметры обрезки клипа не совпадают с его длительностью. Экспорт остановлен, чтобы не сместить монтаж.".into());
        }
        if source_end > media_duration + 0.1 {
            return Err("Один из клипов выходит за пределы исходного видео.".into());
        }
        clips.push(Clip { timeline_start, duration, source_start, source_end });
    }

    if clips.is_empty() {
        return Err("В проекте нет клипов для экспорта.".into());
    }
    clips.sort_by(|a, b| a.timeline_start.partial_cmp(&b.timeline_start).unwrap_or(std::cmp::Ordering::Equal));

    let mut expected_timeline = 0.0;
    let mut previous_source_end = -1.0;
    for clip in &clips {
        if (clip.timeline_start - expected_timeline).abs() > 0.08 {
            return Err("В монтажной шкале есть пустые промежутки или наложения. Эта версия экспорта пока поддерживает непрерывную последовательность клипов.".into());
        }
        if previous_source_end >= 0.0 && clip.source_start + 0.08 < previous_source_end {
            return Err("Обнаружены перекрывающиеся исходные диапазоны клипов; такой монтаж пока не поддерживается.".into());
        }
        expected_timeline = clip.timeline_start + clip.duration;
        previous_source_end = clip.source_end;
    }

    let aspect_ratio = project.get("aspectRatio")
        .and_then(Value::as_str)
        .unwrap_or("9:16");
    let dimensions = output_dimensions(aspect_ratio)?;
    Ok((clips, expected_timeline, has_audio, dimensions, media_duration, expected_source_size))
}

fn emit_progress(app: &AppHandle, progress: u8, processed: f64, total: f64, status: &str) {
    let _ = app.emit("export-progress", ExportProgress {
        progress,
        processed_seconds: processed,
        total_seconds: total,
        status: status.to_string(),
    });
}

pub fn export_project(
    app: AppHandle,
    project_path: String,
    video_path: String,
    output_path: String,
    fill_mode: String,
) -> Result<(), String> {
    if fill_mode != "fill" && fill_mode != "fit" {
        return Err("Неизвестный режим размещения видео в кадре.".into());
    }
    let input = Path::new(&video_path);
    if !input.is_file() {
        return Err("Исходное видео не найдено. Выбери его ещё раз.".into());
    }
    if output_path.trim().is_empty() {
        return Err("Не выбран путь для итогового видео.".into());
    }
    if input.to_string_lossy().eq_ignore_ascii_case(&output_path) {
        return Err("Нельзя сохранить результат поверх исходного видео.".into());
    }
    if let Some(parent) = Path::new(&output_path).parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err("Папка для сохранения результата не существует.".into());
        }
    }

    let project = read_project(&project_path)?;
    let (clips, total_duration, has_audio, (width, height), expected_source_duration, expected_source_size) = extract_clips(&project)?;
    if let Some(expected_size) = expected_source_size {
        let actual_size = fs::metadata(input)
            .map_err(|error| format!("Не удалось прочитать размер исходного видео: {error}"))?
            .len();
        if actual_size != expected_size {
            return Err(format!(
                "Размер выбранного видео не совпадает с исходником проекта: ожидается {} байт, выбрано {} байт. Проверь, что выбрал оригинальный файл.",
                expected_size, actual_size
            ));
        }
    }

    let version = Command::new("ffmpeg")
        .arg("-version")
        .output()
        .map_err(|_| "FFmpeg не найден. Установи FFmpeg для Windows и добавь папку с ffmpeg.exe в системный PATH.".to_string())?;
    if !version.status.success() {
        return Err("Не удалось запустить FFmpeg. Проверь его установку.".into());
    }
    let version_text = String::from_utf8_lossy(&version.stdout);
    let ffmpeg_major = version_text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(2))
        .and_then(|version| version.split('.').next())
        .and_then(|major| major.parse::<u32>().ok())
        .ok_or_else(|| "Не удалось определить версию FFmpeg.".to_string())?;
    // FFmpeg 7+ uses -/filter_complex to read a filter graph from a file.
    // The old -filter_complex_script option was removed in FFmpeg 9.
    let filter_complex_option = if ffmpeg_major >= 7 {
        "-/filter_complex"
    } else {
        "-filter_complex_script"
    };

    let probe = Command::new("ffprobe")
        .args([
            "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(&video_path)
        .output()
        .map_err(|_| "Не найден ffprobe. Установи полную сборку FFmpeg и добавь её папку в PATH.".to_string())?;
    if !probe.status.success() {
        return Err("Не удалось прочитать параметры выбранного видео. Проверь исходный файл.".into());
    }
    let probed_duration: f64 = String::from_utf8_lossy(&probe.stdout)
        .trim()
        .parse()
        .map_err(|_| "Не удалось определить длительность выбранного видео.".to_string())?;
    if (probed_duration - expected_source_duration).abs() > 2.0 {
        return Err(format!(
            "Похоже, выбрано не то исходное видео: в проекте ожидается примерно {:.1} секунды, а у выбранного файла {:.1} секунды.",
            expected_source_duration, probed_duration
        ));
    }

    let count = clips.len();
    let mut graph = String::new();
    if count == 1 {
        graph.push_str("[0:v:0]null[vsrc0];\n");
        if has_audio {
            graph.push_str("[0:a:0]anull[asrc0];\n");
        }
    } else {
        graph.push_str(&format!("[0:v:0]split={count}"));
        for index in 0..count {
            graph.push_str(&format!("[vsrc{index}]"));
        }
        graph.push_str(";\n");
        if has_audio {
            graph.push_str(&format!("[0:a:0]asplit={count}"));
            for index in 0..count {
                graph.push_str(&format!("[asrc{index}]"));
            }
            graph.push_str(";\n");
        }
    }

    let mut concat_inputs = String::new();
    for (index, clip) in clips.iter().enumerate() {
        let start = format!("{:.6}", clip.source_start);
        let duration = format!("{:.6}", clip.duration);
        let video_layout = if fill_mode == "fill" {
            format!(
                "scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}"
            )
        } else {
            format!(
                "scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black"
            )
        };
        graph.push_str(&format!(
            "[vsrc{index}]trim=start={start}:duration={duration},setpts=PTS-STARTPTS,{video_layout},setsar=1,fps=30,format=yuv420p[v{index}];\n"
        ));
        concat_inputs.push_str(&format!("[v{index}]"));
        if has_audio {
            graph.push_str(&format!(
                "[asrc{index}]atrim=start={start}:duration={duration},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a{index}];\n"
            ));
            concat_inputs.push_str(&format!("[a{index}]"));
        }
    }

    if has_audio {
        graph.push_str(&format!(
            "{concat_inputs}concat=n={count}:v=1:a=1[vout][aout]\n"
        ));
    } else {
        graph.push_str(&format!(
            "{concat_inputs}concat=n={count}:v=1:a=0[vout]\n"
        ));
    }

    let nonce = SystemTime::now().duration_since(UNIX_EPOCH)
        .unwrap_or_default().as_nanos();
    let filter_path = std::env::temp_dir().join(format!(
        "clipchamp-auto-editor-{}-{nonce}.ffscript",
        std::process::id()
    ));
    let mut filter_file = fs::File::create(&filter_path)
        .map_err(|error| format!("Не удалось подготовить сценарий экспорта: {error}"))?;
    filter_file.write_all(graph.as_bytes())
        .map_err(|error| format!("Не удалось записать сценарий экспорта: {error}"))?;

    emit_progress(&app, 0, 0.0, total_duration, "Подготовка FFmpeg");

    let mut command = Command::new("ffmpeg");
    command
        .arg("-hide_banner")
        .arg("-loglevel").arg("error")
        .arg("-y")
        .arg("-i").arg(&video_path)
        .arg("-filter_complex_threads").arg("1")
        .arg(filter_complex_option).arg(&filter_path)
        .arg("-map").arg("[vout]");
    if has_audio {
        command.arg("-map").arg("[aout]");
    }
    command
        .arg("-c:v").arg("libx264")
        .arg("-preset").arg("medium")
        .arg("-crf").arg("20")
        .arg("-pix_fmt").arg("yuv420p");
    if has_audio {
        command.arg("-c:a").arg("aac").arg("-b:a").arg("192k");
    }
    command
        .arg("-movflags").arg("+faststart")
        .arg("-progress").arg("pipe:1")
        .arg("-nostats")
        .arg(&output_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = fs::remove_file(&filter_path);
            return Err(format!("Не удалось запустить FFmpeg: {error}"));
        }
    };

    let stderr = child.stderr.take();
    let stderr_reader = thread::spawn(move || {
        let mut text = String::new();
        if let Some(stderr) = stderr {
            let mut reader = BufReader::new(stderr);
            let _ = reader.read_to_string(&mut text);
        }
        text
    });

    if let Some(stdout) = child.stdout.take() {
        let reader = BufReader::new(stdout);
        for line in reader.lines().flatten() {
            if let Some(value) = line.strip_prefix("out_time_us=") {
                if let Ok(microseconds) = value.parse::<f64>() {
                    let processed = (microseconds / 1_000_000.0).max(0.0);
                    let progress = ((processed / total_duration) * 100.0)
                        .floor().clamp(0.0, 99.0) as u8;
                    emit_progress(&app, progress, processed.min(total_duration), total_duration, "Идёт сборка видео");
                }
            } else if line == "progress=end" {
                emit_progress(&app, 100, total_duration, total_duration, "Завершение файла");
            }
        }
    }

    let status = child.wait().map_err(|error| format!("Не удалось дождаться завершения FFmpeg: {error}"))?;
    let _ = fs::remove_file(&filter_path);
    let stderr_text = stderr_reader.join().unwrap_or_default();
    if !status.success() {
        let _ = fs::remove_file(&output_path);
        let details: String = stderr_text.chars().rev().take(3500).collect::<String>().chars().rev().collect();
        let details = if details.trim().is_empty() { "FFmpeg не сообщил подробности.".to_string() } else { details };
        return Err(format!("FFmpeg не смог собрать видео.\n{details}"));
    }

    emit_progress(&app, 100, total_duration, total_duration, "Экспорт завершён");
    Ok(())
}
