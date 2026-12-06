export interface ClipchampItem {
  id: string;
  trackId: string;
  assetId: string;
  startTime: number;
  duration: number;
  speed: number;
  sourceStart: number;
}

export interface ClipchampTrack {
  id: string;
  type: string;
  hidden: boolean;
  items: ClipchampItem[];
}

export interface ClipchampProject {
  name: string;
  version: number | string;
  schemaVersion: string;
  aspectRatio: string;
  duration: number;
  tracks: ClipchampTrack[];
  clipCount: number;
  assetCount: number;
  sourceAsset?: {
    id?: string;
    name?: string;
    duration?: number;
    size?: number;
    width?: number;
    height?: number;
  };
}

type RawRecord = Record<string, unknown>;

function asRecord(value: unknown): RawRecord {
  return value && typeof value === "object" ? value as RawRecord : {};
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function parseClipchampProjectData(value: unknown, fileName = "project.clipchamp"): ClipchampProject {
  const raw = asRecord(value);
  if (raw.flavor !== "clipchamp") {
    throw new Error("Этот файл не распознан как проект Clipchamp.");
  }

  const itemsById = asRecord(asRecord(raw.items).byId);
  const tracksById = asRecord(asRecord(raw.tracks).byId);
  const assetsById = asRecord(asRecord(raw.assets).byId);

  const tracks: ClipchampTrack[] = Object.values(tracksById).map((trackValue) => {
    const track = asRecord(trackValue);
    const ids = Array.isArray(track.itemIds) ? track.itemIds : [];
    const items = ids
      .map((id) => asRecord(itemsById[String(id)]))
      .filter((item) => Object.keys(item).length > 0)
      .map((item): ClipchampItem => ({
        id: String(item.id ?? ""),
        trackId: String(item.trackId ?? track.id ?? ""),
        assetId: String(item.assetId ?? ""),
        startTime: asNumber(item.startTime),
        duration: asNumber(item.duration),
        speed: asNumber(item.speed, 1),
        // In the inspected Clipchamp schema, trim.from is the source start in seconds.
        sourceStart: asNumber(asRecord(item.trim).from)
      }))
      .sort((a, b) => a.startTime - b.startTime);

    return {
      id: String(track.id ?? ""),
      type: String(track.type ?? "unknown"),
      hidden: Boolean(track.hidden),
      items
    };
  });

  const allItems = tracks.flatMap((track) => track.items);
  const duration = allItems.reduce(
    (max, item) => Math.max(max, item.startTime + item.duration),
    0
  );

  const firstAssetEntry = Object.entries(assetsById)[0];
  const firstAsset = firstAssetEntry ? asRecord(firstAssetEntry[1]) : undefined;
  const metadata = asRecord(firstAsset?.metadata);

  return {
    name: String(raw.name ?? fileName.replace(/\.clipchamp$/i, "")),
    version: typeof raw.version === "string" || typeof raw.version === "number" ? raw.version : "—",
    schemaVersion: String(raw.schemaVersion ?? "—"),
    aspectRatio: String(raw.aspectRatio ?? "—"),
    duration,
    tracks,
    clipCount: allItems.length,
    assetCount: Object.keys(assetsById).length,
    sourceAsset: firstAsset ? {
      id: firstAssetEntry?.[0],
      name: typeof firstAsset.name === "string" ? firstAsset.name : undefined,
      duration: asNumber(metadata.duration) || undefined,
      size: asNumber(metadata.size) || undefined,
      width: asNumber(metadata.width) || undefined,
      height: asNumber(metadata.height) || undefined
    } : undefined
  };
}

async function decodeProjectFile(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());

  if (bytes[0] === 0x7b || bytes[0] === 0x5b) {
    return new TextDecoder().decode(bytes);
  }

  if (typeof DecompressionStream === "undefined") {
    throw new Error("Браузер не поддерживает распаковку проекта. Открой сайт в актуальном Chrome или Edge.");
  }

  try {
    const stream = file.stream().pipeThrough(new DecompressionStream("deflate"));
    return await new Response(stream).text();
  } catch {
    throw new Error("Не удалось распаковать файл. Убедись, что выбран исходный файл .clipchamp.");
  }
}

export async function parseClipchampProject(file: File): Promise<ClipchampProject> {
  const text = await decodeProjectFile(file);
  let raw: unknown;

  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Файл распакован, но внутри нет корректного JSON проекта Clipchamp.");
  }

  return parseClipchampProjectData(raw, file.name);
}

export function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return \`${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}\`;
  }
  return \`${minutes}:${String(secs).padStart(2, "0")}\`;
}

export function formatBytes(bytes?: number): string {
  if (!bytes) return "—";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return \`${value.toFixed(unit >= 3 ? 2 : 1)} ${units[unit]}\`;
}
