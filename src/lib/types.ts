import type { Analysis } from "./sqltext";

export type Column = { name: string; type: string; notNull: boolean };
export type IndexInfo = { name: string; unique: boolean; primary: boolean; columns: string[] };
export type ForeignKey = { name: string; columns: string[]; refTable: string; refColumns: string[] };

export type Relation = {
  name: string;
  kind: "table" | "view" | "matview";
  columns: Column[];
  pk: string[];
  indexes: IndexInfo[];
  fks: ForeignKey[];
  sources: string[]; // views / matviews: the relations they read
};

export type CatalogSnapshot = { relations: Relation[] };

/** A schema the learner's role may use (object browser). */
export type SchemaInfo = { name: string; relations: number; own?: "workspace" | "bench" };

export type TablePreview = {
  ok: boolean;
  schema: string;
  table: string;
  columns: string[];
  rows: (string | null)[][];
  more: boolean;
  estimate: number | null;
  error?: "denied" | "locked" | "timeout" | "error";
  detail?: string;
};

export type TableStats = {
  live: number;
  dead: number;
  ins: number;
  upd: number;
  hot: number;
  del: number;
  lastVacuum: string | null;
  lastAnalyze: string | null;
  bytes: number;
  pages: number;
  xidAge: number;
};

// One table of psql output: an optional centered title, the rows, and footer lines (as in \d table).
export type OutputBlock = {
  title?: string;
  columns: string[];
  rows: unknown[][];
  numeric: boolean[]; // right-aligned columns, like psql
  footer?: string[];
  noRowCount?: boolean; // psql prints "(n rows)" only for ordinary query results
};

export type PsqlDisplay = { expanded: "on" | "off" | "auto"; timing: boolean; nullStr: string };

export type StatementResult = {
  sql: string;
  line: number;
  analysis: Analysis;
  command: string | null; // e.g. "DELETE", "SELECT"
  tag?: string | null; // full command tag as psql prints it, e.g. "CREATE TABLE", "INSERT 0 3"
  rowCount: number | null;
  columns: string[];
  rows: unknown[][];
  numeric?: boolean[];
  truncated: boolean;
  ms: number;
  notices: string[];
  error?: string;
  errorCode?: string;
  plan?: unknown; // EXPLAIN (FORMAT JSON)
  // psql emulation
  txBefore?: TxStatus;
  display?: PsqlDisplay;
  expandedOnce?: boolean; // \gx
  blocks?: OutputBlock[]; // meta-command output
  messages?: string[]; // plain lines (\echo, \conninfo, "You are now connected ...")
  hidden?: string[]; // the queries a meta-command ran (psql -E)
  watch?: { seconds: number; sql: string }; // \watch: the browser re-runs sql every n seconds
};

export type TxStatus = "idle" | "in_transaction" | "in_error" | "unknown";

export type RunResponse = {
  ok: boolean;
  pane: string;
  pid: number | null;
  txStatus: TxStatus;
  results: StatementResult[];
  issues?: { key: string; line?: number; detail?: string }[];
  error?: string;
  catalog?: CatalogSnapshot;
  stats?: Record<string, TableStats>;
  statsBefore?: Record<string, TableStats>;
  /** current_schemas(false) of the pane session after the run */
  searchPath?: string[];
};

export type SessionInfo = {
  pane: string;
  pid: number;
  txStatus: TxStatus;
  busy: boolean;
  xid: string | null;
  state: string | null;
  waitEvent: string | null;
  blockedBy: number[];
  locks: { relation: string | null; mode: string; granted: boolean; locktype: string }[];
  query: string | null;
};
