#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod exporter;

use serde_json::Value;
use std::fs;
use std::io::Read;
use flate2::read::ZlibDecoder;

fn load_project(path: &str) -> Result<Value, String> {
    let bytes = fs::read(path).map_err(|error| format!("Не удалось прочитать проект: {error}"))?;
    let first = bytes.iter().copied().find(|byte| !byte.is_ascii_whitespace());
    let json_bytes = if first == Some(b'{') || first == Some(b'[') {
        bytes
    } else {
        let mut decoder = ZlibDecoder::new(bytes.as_slice());
        let mut decoded = Vec::new();
        decoder.read_to_end(&mut decoded)
            .map_err(|error| format!("Не удалось распаковать .clipchamp: {error}"))?;
        decoded
    };
    let project: Value = serde_json::from_slice(&json_bytes)
        .map_err(|error| format!("В проекте некорректный JSON: {error}"))?;
    if project.get("flavor").and_then(Value::as_str) != Some("clipchamp") {
        return Err("Выбранный файл не распознан как проект Clipchamp.".into());
    }
    Ok(project)
}

#[tauri::command]
fn read_clipchamp_project(project_path: String) -> Result<Value, String> {
    load_project(&project_path)
}

#[tauri::command]
async fn export_clipchamp_project(
    app: tauri::AppHandle,
    project_path: String,
    video_path: String,
    output_path: String,
    fill_mode: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        exporter::export_project(app, project_path, video_path, output_path, fill_mode)
    })
    .await
    .map_err(|error| format!("Задача экспорта завершилась с ошибкой: {error}"))?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            read_clipchamp_project,
            export_clipchamp_project
        ])
        .run(tauri::generate_context!())
        .expect("error while running Clipchamp Auto Editor");
}
