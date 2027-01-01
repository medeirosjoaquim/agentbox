// Types for the UI-3 panel (#652, epic #649), so test/hub-comm-feed.test.ts can import the plain ES module
// hub/ui/comm-feed.js with types. The module itself is not compiled (allowJs is off); this describes its exports.

/** One item of the /events stream (hub/stream.ts `StreamItem`): an event, never a body. */
export type StreamItem = { seq: number; at: number; kind: string; member: string | null; task: number | null; text: string };

/** One feed row, as the panel renders it. */
export type FeedRow = {
  seq: number; at: number; kind: string; member: string | null; task: number | null;
  address: string | null; channel: string | null; label: string; subject: string; summary: string;
  msgId: string | null; thread: boolean; linksTo: number | null;
};

export type FeedState = { rows: FeedRow[]; claims: Record<number, number> };
export type FeedFilter = { kind?: string; member?: string; channel?: string; team?: string; text?: string; since?: number };

export const PANEL_ID: string;
export const PANEL_TITLE: string;
export const PANEL_ORDER: number;
export const KIND_LABELS: Record<string, string>;

export function kindLabel(kind: string): string;
export function parseStreamLine(line: string): StreamItem | null;
export function parseStreamChunk(text: string): StreamItem[];
export function rowOf(item: StreamItem): FeedRow;
export function feedState(): FeedState;
export function feedReducer(state: FeedState, item: StreamItem): FeedState;
export function filterFeed(rows: FeedRow[], f?: FeedFilter, teamsOf?: Record<string, string[]>): FeedRow[];
export function replay(rows: FeedRow[], since: number): FeedRow[];
export function nextSince(rows: FeedRow[]): number;
export function threads(rows: FeedRow[]): { channel: string | null; rows: FeedRow[] }[];
export function formatTime(at: number): string;
export function bodyRequest(row: FeedRow): string;
export function backlogItems(raw: unknown): StreamItem[];
export function mount(el: Element, ctx?: unknown): () => void;
