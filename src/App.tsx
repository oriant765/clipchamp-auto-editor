import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  formatBytes,
  formatTime,
  parseClipchampProject,
  parseClipchampProjectData,
  type ClipchampItem,
  type ClipchampProject
} from "./lib/clipchamp";

interface ExportProgress {
  progress: number;
  processed_seconds: number;
  total_seconds: number;
  status: string;
}

export default function App() {
  const isDesktop = isTauri();
  const [project, setProject] = useState<ClipchampProject | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState("");
  const [nativeProjectPath, setNativeProjectPath] = useState<string | null>(null);
  const [nativeVideoPath, setNativeVideoPath] = useState<string | null>(null);
  const [nativeVideoName, setNativeVideoName] = useState("");
  const [selectedItem, setSelectedItem] = useState<ClipchampItem | null>(null);
  const [error, setError] = useState("");
  const [isPlaying, setIsPlaying] = useState(false);
  const [fillMode, setFillMode] = useState<"fill" | "fit">("fill");
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);

  const allItems = useMemo(
    () => project?.tracks.flatMap((track) => track.items) ?? [],
    [project]
  );
  const hasVideo = Boolean(videoFile || nativeVideoPath);
  const isExportReady = Boolean(isDesktop && nativeProjectPath && nativeVideoPath && project);

  useEffect(() => {
    if (!videoFile) {
      setVideoUrl("");
      return;
    }
    const url = URL.createObjectURL(videoFile);
    setVideoUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [videoFile]);

  useEffect(() => {
    if (!videoRef.current || !selectedItem || !videoUrl) return;
    const player = videoRef.current;
    const seek = () => {
      player.currentTime = Math.max(0, selectedItem.sourceStart);
    };
    if (player.readyState >= 1) seek();
    else player.addEventListener("loadedmetadata", seek, { once: true });
    return () => player.removeEventListener("loadedmetadata", seek);
  }, [selectedItem, videoUrl]);

  const resetForNewProject = () => {
    setVideoFile(null);
    setNativeVideoPath(null);
    setNativeVideoName("");
    setSelectedItem(null);
  };

  const chooseProject = async () => {
    setError("");
    if (!isDesktop) {
      projectInputRef.current?.click();
      return;
    }
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: "Проект Clipchamp", extensions: ["clipchamp"] }]
      });
      if (typeof selected !== "string") return;
      const raw = await invoke<unknown>("read_clipchamp_project", { projectPath: selected });
      const fileName = selected.split(/[\\/]/).pop() ?? "project.clipchamp";
      const parsed = parseClipchampProjectData(raw, fileName);
      resetForNewProject();
      setProject(parsed);
      setNativeProjectPath(selected);
      setSelectedItem(parsed.tracks.flatMap((track) => track.items)[0] ?? null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const handleBrowserProject = async (file?: File) => {
    if (!file) return;
    setError("");
    try {
      const parsed = await parseClipchampProject(file);
      resetForNewProject();
      setProject(parsed);
      setNativeProjectPath(null);
      setSelectedItem(parsed.tracks.flatMap((track) => track.items)[0] ?? null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Не удалось открыть проект.");
    }
  };

  const chooseVideo = async () => {
    setError("");
    if (!isDesktop) {
      videoInputRef.current?.click();
      return;
    }
    try {
      const selected = await open({
        multiple: false,
        filters: [{
          name: "Видео",
          extensions: ["mp4", "mov", "mkv", "webm", "avi", "m4v"]
        }]
      });
      if (typeof selected !== "string") return;
      setVideoFile(null);
      setNativeVideoPath(selected);
      setNativeVideoName(selected.split(/[\\/]/).pop() ?? selected);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const togglePlayback = async () => {
    const player = videoRef.current;
    if (!player || !videoUrl) return;
    if (player.paused) {
      try {
        await player.play();
        setIsPlaying(true);
      } catch {
        setError("Не удалось запустить воспроизведение этого видео в браузере.");
      }
    } else {
      player.pause();
      setIsPlaying(false);
    }
  };

  const chooseItem = (item: ClipchampItem) => {
    setSelectedItem(item);
    if (videoRef.current && videoUrl) {
      videoRef.current.currentTime = Math.max(0, item.sourceStart);
    }
  };

  const exportVideo = async () => {
    if (!isExportReady || !nativeProjectPath || !nativeVideoPath || !project) return;
    setError("");
    setExportProgress({ progress: 0, processed_seconds: 0, total_seconds: project.duration, status: "Подготовка" });
    try {
      const outputPath = await save({
        defaultPath: project.name + ".mp4",
        filters: [{ name: "Видео MP4", extensions: ["mp4"] }]
      });
      if (typeof outputPath !== "string") {
        setExportProgress(null);
        return;
      }
      setIsExporting(true);
      const unlisten = await listen<ExportProgress>("export-progress", (event) => {
        setExportProgress(event.payload);
      });
      try {
        await invoke("export_clipchamp_project", {
          projectPath: nativeProjectPath,
          videoPath: nativeVideoPath,
          outputPath,
          fillMode
        });
        setExportProgress({
          progress: 100,
          processed_seconds: project.duration,
          total_seconds: project.duration,
          status: "Экспорт завершён"
        });
      } finally {
        unlisten();
      }
    } catch (reason) {
      setExportProgress(null);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Clipchamp Auto Editor">
          <span className="brand-mark">C</span>
          <span>Clipchamp <b>Auto Editor</b></span>
        </a>
        <div className="topbar-right">
          <span className="local-indicator"><i /> Обработка на этом устройстве</span>
          <span className="version">{isDesktop ? "WINDOWS APP" : "WEB PREVIEW"}</span>
        </div>
      </header>

      <section className="workspace">
        <aside className="sidebar">
          <div className="section-label">ПРОЕКТ</div>
          <h1>Автоматический монтаж</h1>
          <p className="muted">Открой проект Clipchamp и добавь исходное видео, чтобы подготовить экспорт.</p>

          <input
            ref={projectInputRef}
            className="hidden-input"
            type="file"
            accept=".clipchamp,application/json"
            onChange={(event) => void handleBrowserProject(event.target.files?.[0])}
          />
          <button className="file-drop" onClick={() => void chooseProject()}>
            <span className="upload-icon">↑</span>
            <strong>{project ? "Заменить проект" : "Открыть проект Clipchamp"}</strong>
            <small>.clipchamp</small>
          </button>

          <input
            ref={videoInputRef}
            className="hidden-input"
            type="file"
            accept="video/*,.mp4,.mov,.mkv,.webm"
            disabled={!project}
            onChange={(event) => {
              setVideoFile(event.target.files?.[0] ?? null);
              setNativeVideoPath(null);
              setNativeVideoName("");
            }}
          />
          <button className={"file-drop secondary " + (!project ? "disabled" : "")}
            disabled={!project} onClick={() => void chooseVideo()}>
            <span className="upload-icon">＋</span>
            <strong>{hasVideo ? "Заменить исходное видео" : "Добавить исходное видео"}</strong>
            <small>{videoFile?.name || nativeVideoName || "MP4, MOV, MKV и другие форматы"}</small>
          </button>

          {error && <div className="error-box">{error}</div>}

          {project && (
            <div className="project-details">
              <div className="section-label">СВЕДЕНИЯ О ПРОЕКТЕ</div>
              <div className="detail-row"><span>Название</span><b>{project.name}</b></div>
              <div className="detail-row"><span>Формат</span><b>{project.aspectRatio}</b></div>
              <div className="detail-row"><span>Длительность</span><b>{formatTime(project.duration)}</b></div>
              <div className="detail-row"><span>Фрагменты</span><b>{project.clipCount}</b></div>
              <div className="detail-row"><span>Дорожки</span><b>{project.tracks.length}</b></div>
              <div className="detail-row"><span>Версия</span><b>{project.version}</b></div>
              {project.sourceAsset && (
                <>
                  <div className="detail-divider" />
                  <div className="section-label">ИСХОДНЫЙ МАТЕРИАЛ</div>
                  <div className="detail-row"><span>Файл в проекте</span><b title={project.sourceAsset.name}>{project.sourceAsset.name ?? "Видео"}</b></div>
                  <div className="detail-row"><span>Размер</span><b>{formatBytes(project.sourceAsset.size)}</b></div>
                </>
              )}
            </div>
          )}
          <div className="sidebar-footer">
            <span className="privacy-dot" />
            Видео не загружается на сервер
          </div>
        </aside>

        <section className="editor">
          <div className="preview-toolbar">
            <div>
              <span className="section-label">ПРЕДПРОСМОТР</span>
              <span className="preview-title">{selectedItem ? "Фрагмент " + (allItems.indexOf(selectedItem) + 1) + " из " + allItems.length : "Нет выбранного фрагмента"}</span>
            </div>
            <div className="preview-meta">{project?.aspectRatio ?? "9:16"}</div>
          </div>

          <div className="preview-stage">
            {videoUrl ? (
              <video
                ref={videoRef}
                src={videoUrl}
                controls
                playsInline
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
              />
            ) : (
              <div className="preview-placeholder">
                <div className="placeholder-play">▶</div>
                <strong>{nativeVideoPath ? "Исходное видео выбрано" : project ? "Добавь исходное видео" : "Предпросмотр проекта"}</strong>
                <span>{nativeVideoPath ? "Файл будет читаться напрямую с диска при экспорте" : "Выбранный фрагмент будет открываться здесь"}</span>
              </div>
            )}
          </div>

          <div className="transport">
            <button className="transport-button" onClick={togglePlayback} disabled={!videoUrl}>
              {isPlaying ? "Ⅱ" : "▶"}
            </button>
            <span className="transport-time">
              {selectedItem ? formatTime(selectedItem.startTime) : "00:00"}
              <span> / {formatTime(project?.duration ?? 0)}</span>
            </span>
            <span className="transport-hint">{videoFile?.name || nativeVideoName || "Исходное видео не выбрано"}</span>
          </div>

          <section className="timeline-panel">
            <div className="timeline-header">
              <div>
                <span className="section-label">МОНТАЖНАЯ ШКАЛА</span>
                <strong>{project ? project.clipCount + " фрагментов" : "Пока нет проекта"}</strong>
              </div>
              <span className="timeline-duration">{formatTime(project?.duration ?? 0)}</span>
            </div>

            {project ? (
              <div className="timeline-scroll">
                <div className="timeline-ruler" style={{ width: Math.max(900, project.duration * 0.24) + "px" }}>
                  {Array.from({ length: Math.ceil(project.duration / 600) + 1 }, (_, index) => (
                    <span key={index} style={{ left: (index * 600 * 0.24) + "px" }}>{formatTime(index * 600)}</span>
                  ))}
                </div>
                {project.tracks.map((track) => (
                  <div className="track-row" key={track.id}>
                    <div className="track-label">
                      <b>{track.type === "video" ? "Видео" : track.type}</b>
                      <small>{track.items.length} клипов</small>
                    </div>
                    <div className="track-canvas" style={{ width: Math.max(900, project.duration * 0.24) + "px" }}>
                      {track.items.map((item, index) => {
                        const isSelected = selectedItem?.id === item.id;
                        return (
                          <button
                            key={item.id}
                            className={"clip-block " + (isSelected ? "selected" : "")}
                            style={{
                              left: (item.startTime * 0.24) + "px",
                              width: Math.max(5, item.duration * 0.24 - 2) + "px"
                            }}
                            title={"Фрагмент " + (index + 1) + ": " + formatTime(item.startTime) + " — " + formatTime(item.startTime + item.duration)}
                            onClick={() => chooseItem(item)}
                            aria-label={"Выбрать фрагмент " + (index + 1)}
                          >
                            {item.duration > 22 && <span>{index + 1}</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-timeline">Импортируй .clipchamp, чтобы построить таймлайн автоматически.</div>
            )}
          </section>

          <footer className="editor-footer">
            <div className="export-settings">
              <label className="fill-select">
                <span>Кадр</span>
                <select value={fillMode} onChange={(event) => setFillMode(event.target.value as "fill" | "fit")} disabled={!isDesktop}>
                  <option value="fill">Заполнить (обрезать края)</option>
                  <option value="fit">Вписать (с полями)</option>
                </select>
              </label>
              <div className="export-status">
                <span className={project && hasVideo ? "status-ready" : "status-waiting"} />
                {isExporting && exportProgress
                  ? exportProgress.status + " · " + exportProgress.progress + "%"
                  : exportProgress?.progress === 100
                    ? "Экспорт завершён"
                    : project && hasVideo
                    ? (isDesktop ? "Файлы готовы к локальному экспорту" : "Файлы выбраны; экспортируй в Windows-приложении")
                    : isDesktop
                      ? "Ожидание файлов"
                      : "Экспорт больших файлов доступен в Windows-приложении"}
              </div>
              {isExporting && exportProgress && (
                <div className="progress-track"><div style={{ width: exportProgress.progress + "%" }} /></div>
              )}
            </div>
            <button className="export-button" disabled={!isExportReady || isExporting} onClick={() => void exportVideo()}>
              {isExporting ? "Экспорт " + (exportProgress?.progress ?? 0) + "%" : "Экспортировать видео"}
              <span>↗</span>
            </button>
          </footer>
        </section>
      </section>
    </main>
  );
}
