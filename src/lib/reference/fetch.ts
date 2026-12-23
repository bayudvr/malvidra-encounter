import { encounterBase, encounterPath, referenceSourceBase } from "@/lib/encounter-activity";
import type {
  AdventureIndexEntry,
  AdventureSection,
  EncounterShapeEntry,
  LegendaryGroupEntry,
  LootTables,
  ReferenceDetail,
  ReferenceIndexEntry,
} from "@/lib/reference/types";

// Share pending and successful requests for the same reference file.
const referenceCache = new Map<string, Promise<unknown>>();

async function fetchJson(url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Failed to fetch reference data: ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

function loadJson<T>(primary: string, fallback?: string): Promise<T> {
  let pending = referenceCache.get(primary);
  if (!pending) {
    pending = fetchJson(primary)
      .catch((error) => {
        if (fallback) return fetchJson(fallback);
        throw error;
      })
      .catch((error) => {
        referenceCache.delete(primary);
        throw error;
      });
    referenceCache.set(primary, pending);
  }
  return pending as Promise<T>;
}

function loadRemoteReference<T>(file: string) {
  const direct = referenceSourceBase + file;
  const proxy = encounterPath("/api/activity-reference/") + file;
  return encounterBase ? loadJson<T>(proxy, direct) : loadJson<T>(direct, proxy);
}

/** Fetched once per page load and cached — the local name/type/source index. */
export function loadReferenceIndex(): Promise<ReferenceIndexEntry[]> {
  return loadJson(encounterPath("/reference-index.json"));
}

// Which array a given index entry's book file keys its rows under. Almost always the type name
// itself (monster/spell/trap/hazard/object) — the one exception is "item", which is split across
// two source files with different array names (items.json's `item` vs items-base.json's
// `baseitem`), told apart by the entry's own `file` pointer.
function bookKeyForEntry(entry: ReferenceIndexEntry): string {
  if (entry.type === "item") return entry.file.endsWith("items-base.json") ? "baseitem" : "item";
  return entry.type;
}

/** Load the matching book entry when its details aren't already in the index. */
export async function loadReferenceDetail(entry: ReferenceIndexEntry): Promise<ReferenceDetail> {
  if (entry.type === "condition" || entry.type === "disease" || entry.type === "status") {
    return entry as unknown as ReferenceDetail;
  }
  const book = await loadRemoteReference<Record<string, unknown[]>>(entry.file);
  const key = bookKeyForEntry(entry);
  const rows = book[key] ?? [];
  const found = rows.find(
    (r) => (r as { name?: string }).name === entry.name && (r as { source?: string }).source === entry.source,
  );
  if (!found) throw new Error(`"${entry.name}" (${entry.source}) not found in ${entry.file}`);
  return found as ReferenceDetail;
}

/** Local adventure metadata with chapter names and links to full adventure files. */
export function loadAdventureIndex(): Promise<AdventureIndexEntry[]> {
  return loadJson(encounterPath("/adventure-index.json"));
}

/** All of one adventure's top-level chapters/sections, in book order. */
export async function loadAdventure(entry: AdventureIndexEntry): Promise<AdventureSection[]> {
  const json = await loadRemoteReference<{ data?: AdventureSection[] }>(entry.file);
  return json.data ?? [];
}

export async function loadLegendaryGroups(): Promise<LegendaryGroupEntry[]> {
  const json = await loadRemoteReference<{ legendaryGroup?: LegendaryGroupEntry[] }>("bestiary/legendarygroups.json");
  return json.legendaryGroup ?? [];
}

export async function findLegendaryGroup(
  name: string,
  source: string,
): Promise<LegendaryGroupEntry | null> {
  const groups = await loadLegendaryGroups();
  return groups.find((g) => g.name === name && g.source === source) ?? null;
}

/** The DMG's Individual/Hoard treasure tables, keyed by CR bracket. */
export function loadLootTables(): Promise<LootTables> {
  return loadRemoteReference("loot.json");
}

/** 5etools' encounter-shape templates. */
export async function loadEncounterShapes(): Promise<EncounterShapeEntry[]> {
  const json = await loadRemoteReference<{ encounterShape?: EncounterShapeEntry[] }>("encounterbuilder.json");
  return json.encounterShape ?? [];
}
