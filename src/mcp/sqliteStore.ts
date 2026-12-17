import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

const nodeRequire = createRequire(import.meta.url);
let DatabaseSync: typeof import("node:sqlite").DatabaseSync;
try {
  ({ DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite"));
} catch (err) {
  throw new Error(
    `blockmind-mcp requires Node.js >= 22.13 with built-in node:sqlite support (current: ${process.version}): ${
      err instanceof Error ? err.message : String(err)
    }`
  );
}
import {
  bytesToFloat32,
  dotProduct,
  float32ToBytes,
} from "../knowledge/embeddingClient";
import {
  ConceptChainResult,
  RELATION_LABELS,
  normalizeConceptKey,
  traceConceptChain,
} from "../knowledge/hybridRetriever";
import { extractExactIdentifiers, tokenize } from "../retrieval/tokenizer";
import type {
  CardLinkRelation,
  KnowledgeCard,
  KnowledgeCardLink,
  MasteryStatus,
  RecalledKnowledgeCard,
} from "../types/models";

export interface VaultFileMeta {
  filePath: string;
  mtimeMs: number;
  size: number;
}

interface SqlCardRow {
  card_id: string;
  project_id: string;
  thread_id: string | null;
  source_path: string | null;
  block_id: string | null;
  heading_path_json: string;
  core_question: string;
  concise_answer: string;
  concepts_json: string;
  misconceptions_json: string;
  links_json: string;
  mastery: string;
  origin: string;
  distilled_msg_count: number;
  content_hash: string;
  custom_sections?: string | null;
  file_path: string | null;
  file_mtime_ms: number | null;
  file_size: number | null;
  created_at: string;
  updated_at: string;
}

function rowToCard(row: SqlCardRow): KnowledgeCard {
  const safeParseArr = <T>(raw: string): T[] => {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  };

  return {
    schema: "blockmind-card/v1",
    cardId: row.card_id,
    projectId: row.project_id,
    threadId: row.thread_id || undefined,
    sourcePath: row.source_path || undefined,
    blockId: row.block_id || undefined,
    headingPath: safeParseArr<string>(row.heading_path_json),
    coreQuestion: row.core_question,
    conciseAnswer: row.concise_answer,
    concepts: safeParseArr<string>(row.concepts_json),
    misconceptions: safeParseArr<string>(row.misconceptions_json),
    links: safeParseArr<KnowledgeCardLink>(row.links_json),
    mastery: (row.mastery as MasteryStatus) || "unassessed",
    origin: row.origin === "mcp" ? "mcp" : "obsidian",
    distilledMsgCount: Number(row.distilled_msg_count) || 0,
    contentHash: row.content_hash,
    customSections: row.custom_sections?.trim() || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Builds a safe FTS5 MATCH expression over pre-tokenized terms so punctuation,
 * operators (`+`, `-`, `:`, `*`), or slashes in technical queries never crash SQLite.
 */
export function buildSafeFtsQuery(query: string): string {
  const tokens = Array.from(new Set(tokenize(query)))
    .map((t) =>
      t
        .replace(/[^\p{L}\p{N}_.-]/gu, "")
        .replace(/^[.-]+|[.-]+$/g, "")
        .trim()
    )
    .filter((t) => t.length > 0)
    .slice(0, 48);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

/**
 * Node 22+ built-in `node:sqlite` + FTS5 + Float32 BLOB persistence and hybrid
 * retrieval engine backing `blockmind-mcp`.
 */
export class SqliteKnowledgeStore {
  private db: DatabaseSyncType;
  private txDepth = 0;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS cards (
        card_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        thread_id TEXT,
        source_path TEXT,
        block_id TEXT,
        heading_path_json TEXT NOT NULL DEFAULT '[]',
        core_question TEXT NOT NULL,
        concise_answer TEXT NOT NULL,
        concepts_json TEXT NOT NULL DEFAULT '[]',
        misconceptions_json TEXT NOT NULL DEFAULT '[]',
        links_json TEXT NOT NULL DEFAULT '[]',
        mastery TEXT NOT NULL DEFAULT 'unassessed',
        origin TEXT NOT NULL DEFAULT 'obsidian',
        distilled_msg_count INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL,
        custom_sections TEXT NOT NULL DEFAULT '',
        file_path TEXT,
        file_mtime_ms REAL,
        file_size INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cards_project_mastery ON cards(project_id, mastery);
      CREATE INDEX IF NOT EXISTS idx_cards_thread ON cards(thread_id);
      CREATE INDEX IF NOT EXISTS idx_cards_file_path ON cards(file_path);

      CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
        card_id UNINDEXED,
        project_id UNINDEXED,
        concepts_tokens,
        question_tokens,
        body_tokens
      );

      CREATE TABLE IF NOT EXISTS card_links (
        source_card_id TEXT NOT NULL,
        target_card_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        reason TEXT,
        PRIMARY KEY (source_card_id, target_card_id),
        FOREIGN KEY (source_card_id) REFERENCES cards(card_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_card_links_target ON card_links(target_card_id);

      CREATE TABLE IF NOT EXISTS card_embeddings (
        card_id TEXT PRIMARY KEY,
        model_key TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        FOREIGN KEY (card_id) REFERENCES cards(card_id) ON DELETE CASCADE
      );
    `);

    // Additive migration for pre-0.3.0 databases lacking custom_sections
    const cols = this.db
      .prepare("PRAGMA table_info(cards)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "custom_sections")) {
      this.db.exec(
        "ALTER TABLE cards ADD COLUMN custom_sections TEXT NOT NULL DEFAULT ''"
      );
    }
  }

  close(): void {
    this.db.close();
  }

  runInTransaction<T>(fn: () => T): T {
    const isOuter = this.txDepth === 0;
    if (isOuter) {
      this.db.exec("BEGIN IMMEDIATE");
    }
    this.txDepth++;
    try {
      const res = fn();
      if (isOuter) {
        this.db.exec("COMMIT");
      }
      return res;
    } catch (err) {
      if (isOuter) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback errors
        }
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  getFileStateMap(): Map<
    string,
    { cardId: string; mtimeMs: number; size: number; contentHash: string }
  > {
    const out = new Map<
      string,
      { cardId: string; mtimeMs: number; size: number; contentHash: string }
    >();
    const rows = this.db
      .prepare(
        "SELECT card_id, file_path, file_mtime_ms, file_size, content_hash FROM cards WHERE file_path IS NOT NULL"
      )
      .all() as Array<{
      card_id: string;
      file_path: string;
      file_mtime_ms: number | null;
      file_size: number | null;
      content_hash: string;
    }>;
    for (const r of rows) {
      out.set(r.file_path, {
        cardId: r.card_id,
        mtimeMs: r.file_mtime_ms ?? 0,
        size: r.file_size ?? 0,
        contentHash: r.content_hash,
      });
    }
    return out;
  }

  upsertCard(card: KnowledgeCard, fileMeta?: VaultFileMeta): void {
    this.runInTransaction(() => {
      this.upsertCardInternal(card, fileMeta);
    });
  }

  upsertCardBatch(
    items: Array<{ card: KnowledgeCard; fileMeta?: VaultFileMeta }>
  ): void {
    if (items.length === 0) return;
    this.runInTransaction(() => {
      for (const item of items) {
        this.upsertCardInternal(item.card, item.fileMeta);
      }
    });
  }

  private upsertCardInternal(
    card: KnowledgeCard,
    fileMeta?: VaultFileMeta
  ): void {
    this.db
      .prepare(
        `INSERT INTO cards (
          card_id, project_id, thread_id, source_path, block_id,
          heading_path_json, core_question, concise_answer,
          concepts_json, misconceptions_json, links_json,
          mastery, origin, distilled_msg_count, content_hash, custom_sections,
          file_path, file_mtime_ms, file_size, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(card_id) DO UPDATE SET
          project_id = excluded.project_id,
          thread_id = excluded.thread_id,
          source_path = excluded.source_path,
          block_id = excluded.block_id,
          heading_path_json = excluded.heading_path_json,
          core_question = excluded.core_question,
          concise_answer = excluded.concise_answer,
          concepts_json = excluded.concepts_json,
          misconceptions_json = excluded.misconceptions_json,
          links_json = excluded.links_json,
          mastery = excluded.mastery,
          origin = excluded.origin,
          distilled_msg_count = excluded.distilled_msg_count,
          content_hash = excluded.content_hash,
          custom_sections = excluded.custom_sections,
          file_path = COALESCE(excluded.file_path, cards.file_path),
          file_mtime_ms = COALESCE(excluded.file_mtime_ms, cards.file_mtime_ms),
          file_size = COALESCE(excluded.file_size, cards.file_size),
          updated_at = excluded.updated_at`
      )
      .run(
        card.cardId,
        card.projectId,
        card.threadId ?? null,
        card.sourcePath ?? null,
        card.blockId ?? null,
        JSON.stringify(card.headingPath),
        card.coreQuestion,
        card.conciseAnswer,
        JSON.stringify(card.concepts),
        JSON.stringify(card.misconceptions),
        JSON.stringify(card.links),
        card.mastery,
        card.origin,
        card.distilledMsgCount,
        card.contentHash,
        card.customSections ?? "",
        fileMeta?.filePath ?? null,
        fileMeta?.mtimeMs ?? null,
        fileMeta?.size ?? null,
        card.createdAt,
        card.updatedAt
      );

    // Refresh pre-tokenized FTS5 entry
    this.db.prepare("DELETE FROM cards_fts WHERE card_id = ?").run(card.cardId);
    const conceptsTokens = tokenize(card.concepts.join(" ")).join(" ");
    const questionTokens = tokenize(card.coreQuestion).join(" ");
    const bodyTokens = tokenize(
      `${card.conciseAnswer}\n${card.misconceptions.join(" ")}\n${card.customSections ?? ""}\n${card.headingPath.join(" ")}`
    ).join(" ");
    this.db
      .prepare(
        "INSERT INTO cards_fts (card_id, project_id, concepts_tokens, question_tokens, body_tokens) VALUES (?, ?, ?, ?, ?)"
      )
      .run(
        card.cardId,
        card.projectId,
        conceptsTokens,
        questionTokens,
        bodyTokens
      );

    // Refresh directed link edges
    this.db
      .prepare("DELETE FROM card_links WHERE source_card_id = ?")
      .run(card.cardId);
    const insertLink = this.db.prepare(
      "INSERT OR REPLACE INTO card_links (source_card_id, target_card_id, relation, reason) VALUES (?, ?, ?, ?)"
    );
    for (const link of card.links) {
      if (!link.targetCardId || link.targetCardId === card.cardId) continue;
      insertLink.run(
        card.cardId,
        link.targetCardId,
        link.relation,
        link.reason ?? null
      );
    }

    // Invalidate stale embedding if contentHash changed
    this.db
      .prepare(
        "DELETE FROM card_embeddings WHERE card_id = ? AND content_hash != ?"
      )
      .run(card.cardId, card.contentHash);
  }

  deleteCard(cardId: string): void {
    this.runInTransaction(() => {
      this.db.prepare("DELETE FROM cards_fts WHERE card_id = ?").run(cardId);
      this.db
        .prepare("DELETE FROM card_links WHERE target_card_id = ?")
        .run(cardId);
      this.db.prepare("DELETE FROM cards WHERE card_id = ?").run(cardId);
    });
  }

  deleteCardsBatch(cardIds: string[]): void {
    if (cardIds.length === 0) return;
    this.runInTransaction(() => {
      const delFts = this.db.prepare("DELETE FROM cards_fts WHERE card_id = ?");
      const delTargetLinks = this.db.prepare(
        "DELETE FROM card_links WHERE target_card_id = ?"
      );
      const delCard = this.db.prepare("DELETE FROM cards WHERE card_id = ?");
      for (const id of cardIds) {
        delFts.run(id);
        delTargetLinks.run(id);
        delCard.run(id);
      }
    });
  }

  upsertEmbedding(
    cardId: string,
    modelKey: string,
    contentHash: string,
    vector: Float32Array
  ): void {
    this.db
      .prepare(
        `INSERT INTO card_embeddings (card_id, model_key, content_hash, vector)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(card_id) DO UPDATE SET
           model_key = excluded.model_key,
           content_hash = excluded.content_hash,
           vector = excluded.vector`
      )
      .run(cardId, modelKey, contentHash, float32ToBytes(vector));
  }

  getEmbedding(
    cardId: string
  ): { modelKey: string; contentHash: string; vector: Float32Array } | null {
    const row = this.db
      .prepare(
        "SELECT model_key, content_hash, vector FROM card_embeddings WHERE card_id = ?"
      )
      .get(cardId) as
      | { model_key: string; content_hash: string; vector: Uint8Array }
      | undefined;
    if (!row) return null;
    return {
      modelKey: row.model_key,
      contentHash: row.content_hash,
      vector: bytesToFloat32(row.vector),
    };
  }

  getCard(cardId: string): KnowledgeCard | null {
    const row = this.db
      .prepare("SELECT * FROM cards WHERE card_id = ?")
      .get(cardId) as SqlCardRow | undefined;
    return row ? rowToCard(row) : null;
  }

  getCardByThreadId(threadId: string): KnowledgeCard | null {
    const row = this.db
      .prepare("SELECT * FROM cards WHERE thread_id = ?")
      .get(threadId) as SqlCardRow | undefined;
    return row ? rowToCard(row) : null;
  }

  listCards(filters?: {
    projectId?: string;
    mastery?: MasteryStatus | "all";
    concept?: string;
    limit?: number;
  }): KnowledgeCard[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filters?.projectId && filters.projectId !== "*") {
      clauses.push("project_id = ?");
      args.push(filters.projectId);
    }
    if (filters?.mastery && filters.mastery !== "all") {
      clauses.push("mastery = ?");
      args.push(filters.mastery);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const hasConceptFilter = Boolean(filters?.concept?.trim());
    const rawLimit =
      typeof filters?.limit === "number" &&
      Number.isFinite(filters.limit) &&
      !Number.isNaN(filters.limit)
        ? Math.max(1, Math.round(filters.limit))
        : undefined;

    if (hasConceptFilter) {
      const rows = this.db
        .prepare(`SELECT * FROM cards ${where} ORDER BY updated_at DESC`)
        .all(...args) as unknown as SqlCardRow[];
      const needle = normalizeConceptKey(filters!.concept!);
      const filtered = rows
        .map(rowToCard)
        .filter((c) =>
          c.concepts.some((con) => normalizeConceptKey(con) === needle)
        );
      return rawLimit !== undefined ? filtered.slice(0, rawLimit) : filtered;
    }

    if (rawLimit !== undefined) {
      const rows = this.db
        .prepare(`SELECT * FROM cards ${where} ORDER BY updated_at DESC LIMIT ?`)
        .all(...args, rawLimit) as unknown as SqlCardRow[];
      return rows.map(rowToCard);
    }

    const rows = this.db
      .prepare(`SELECT * FROM cards ${where} ORDER BY updated_at DESC`)
      .all(...args) as unknown as SqlCardRow[];
    return rows.map(rowToCard);
  }

  getStats(projectId?: string): { total: number; weak: number; vectors: number } {
    const scoped = projectId && projectId !== "*" ? projectId : undefined;
    const where = scoped ? "WHERE project_id = ?" : "";
    const args = scoped ? [scoped] : [];
    const counts = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN mastery IN ('learning', 'shaky') THEN 1 ELSE 0 END) AS weak
         FROM cards ${where}`
      )
      .get(...args) as { total: number; weak: number | null };

    const vecCountRow = scoped
      ? (this.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM card_embeddings e JOIN cards c ON e.card_id = c.card_id WHERE c.project_id = ?"
          )
          .get(scoped) as { cnt: number })
      : (this.db
          .prepare("SELECT COUNT(*) AS cnt FROM card_embeddings")
          .get() as { cnt: number });

    return {
      total: Number(counts.total) || 0,
      weak: Number(counts.weak) || 0,
      vectors: Number(vecCountRow.cnt) || 0,
    };
  }

  listProjects(): Array<{
    projectId: string;
    total: number;
    weak: number;
    mastered: number;
    unassessed: number;
    updatedAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT
           project_id,
           COUNT(*) AS total,
           SUM(CASE WHEN mastery IN ('learning', 'shaky') THEN 1 ELSE 0 END) AS weak,
           SUM(CASE WHEN mastery = 'mastered' THEN 1 ELSE 0 END) AS mastered,
           SUM(CASE WHEN mastery = 'unassessed' THEN 1 ELSE 0 END) AS unassessed,
           MAX(updated_at) AS updated_at
         FROM cards
         GROUP BY project_id
         ORDER BY updated_at DESC`
      )
      .all() as Array<{
      project_id: string;
      total: number;
      weak: number | null;
      mastered: number | null;
      unassessed: number | null;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      projectId: r.project_id,
      total: Number(r.total) || 0,
      weak: Number(r.weak) || 0,
      mastered: Number(r.mastered) || 0,
      unassessed: Number(r.unassessed) || 0,
      updatedAt: r.updated_at || "",
    }));
  }

  getGraphData(
    projectId?: string,
    limit = 80
  ): {
    nodes: Array<{
      id: string;
      projectId: string;
      label: string;
      mastery: MasteryStatus;
      concepts: string[];
      updatedAt: string;
    }>;
    edges: Array<{
      source: string;
      target: string;
      relation: CardLinkRelation | "shared-concept";
      reason?: string;
    }>;
  } {
    const scoped = projectId && projectId !== "*" ? projectId : undefined;
    const cards = this.listCards({ projectId: scoped, limit });
    const cardSet = new Set(cards.map((c) => c.cardId));

    const nodes = cards.map((c) => ({
      id: c.cardId,
      projectId: c.projectId,
      label:
        c.coreQuestion.length > 42
          ? `${c.coreQuestion.slice(0, 41)}…`
          : c.coreQuestion,
      mastery: c.mastery,
      concepts: c.concepts.slice(0, 6),
      updatedAt: c.updatedAt,
    }));

    const edges: Array<{
      source: string;
      target: string;
      relation: CardLinkRelation | "shared-concept";
      reason?: string;
    }> = [];
    const seenEdgeKeys = new Set<string>();

    for (const c of cards) {
      for (const link of c.links) {
        if (!cardSet.has(link.targetCardId) || link.targetCardId === c.cardId) {
          continue;
        }
        const key = `${c.cardId}=>${link.targetCardId}:${link.relation}`;
        if (seenEdgeKeys.has(key)) continue;
        seenEdgeKeys.add(key);
        edges.push({
          source: c.cardId,
          target: link.targetCardId,
          relation: link.relation,
          reason: link.reason,
        });
      }
    }

    // Add lightweight shared-concept links between cards lacking explicit edges
    const byConcept = new Map<string, string[]>();
    for (const c of cards) {
      for (const con of c.concepts) {
        const key = normalizeConceptKey(con);
        if (!key) continue;
        let arr = byConcept.get(key);
        if (!arr) {
          arr = [];
          byConcept.set(key, arr);
        }
        arr.push(c.cardId);
      }
    }
    for (const [con, ids] of byConcept.entries()) {
      if (ids.length < 2 || ids.length > 6) continue;
      for (let i = 0; i < ids.length - 1 && edges.length < 180; i++) {
        const a = ids[i];
        const b = ids[i + 1];
        const fwd = `${a}=>${b}`;
        const rev = `${b}=>${a}`;
        const hasExplicit =
          Array.from(seenEdgeKeys).some(
            (k) => k.startsWith(`${fwd}:`) || k.startsWith(`${rev}:`)
          );
        if (hasExplicit) continue;
        const pairKey = a < b ? `${a}<->${b}` : `${b}<->${a}`;
        if (seenEdgeKeys.has(pairKey)) continue;
        seenEdgeKeys.add(pairKey);
        edges.push({
          source: a,
          target: b,
          relation: "shared-concept",
          reason: con,
        });
      }
    }

    return { nodes, edges };
  }

  /**
   * Executes 3-way hybrid retrieval inside SQLite (Weighted FTS5 + Float32 BLOB
   * Cosine Similarity + 1-hop `card_links` & shared-concept graph + RRF fusion).
   */
  searchHybrid(params: {
    projectId: string;
    query: string;
    queryVector?: Float32Array | null;
    vectorModelKey?: string;
    topK: number;
    minScore: number;
    weakCardBoost: number;
    excludeThreadId?: string;
    excludeCardIds?: Set<string>;
    conceptFilter?: string;
    masteryFilter?: MasteryStatus | "all";
  }): RecalledKnowledgeCard[] {
    const scopedProjectId =
      params.projectId && params.projectId !== "*"
        ? params.projectId
        : undefined;
    const projectCards = this.listCards({
      projectId: scopedProjectId,
    });
    if (projectCards.length === 0) return [];

    const cardById = new Map<string, KnowledgeCard>();
    for (const c of projectCards) cardById.set(c.cardId, c);

    // Channel 1: SQLite FTS5 weighted BM25 (negative score: lower = better match)
    const lexScores = new Map<string, number>();
    const ftsMatch = buildSafeFtsQuery(params.query);
    const queryExactIds = extractExactIdentifiers(params.query);
    const conceptNorm = params.conceptFilter
      ? normalizeConceptKey(params.conceptFilter)
      : "";

    if (ftsMatch) {
      const ftsRows = scopedProjectId
        ? (this.db
            .prepare(
              `SELECT card_id, bm25(cards_fts, 0.0, 0.0, 3.0, 2.0, 1.0) AS rank_score
               FROM cards_fts
               WHERE project_id = ? AND cards_fts MATCH ?
               ORDER BY rank_score ASC
               LIMIT 24`
            )
            .all(scopedProjectId, ftsMatch) as Array<{
            card_id: string;
            rank_score: number;
          }>)
        : (this.db
            .prepare(
              `SELECT card_id, bm25(cards_fts, 0.0, 0.0, 3.0, 2.0, 1.0) AS rank_score
               FROM cards_fts
               WHERE cards_fts MATCH ?
               ORDER BY rank_score ASC
               LIMIT 24`
            )
            .all(ftsMatch) as Array<{
            card_id: string;
            rank_score: number;
          }>);

      for (const r of ftsRows) {
        const card = cardById.get(r.card_id);
        if (!card) continue;
        // Convert negative FTS5 BM25 to positive score preserving strict rank order
        let score = Math.max(1e-9, -Number(r.rank_score));
        if (queryExactIds.length > 0) {
          const cardExacts = new Set(
            extractExactIdentifiers(
              `${card.concepts.join(" ")} ${card.coreQuestion} ${card.conciseAnswer}`
            )
          );
          if (queryExactIds.some((q) => cardExacts.has(q))) {
            score *= 2.2;
          }
        }
        lexScores.set(r.card_id, score);
      }
    }

    if (conceptNorm) {
      for (const c of projectCards) {
        if (c.concepts.some((con) => normalizeConceptKey(con) === conceptNorm)) {
          lexScores.set(c.cardId, (lexScores.get(c.cardId) ?? 0) + 5.0);
        }
      }
    }

    const passes = (card: KnowledgeCard): boolean => {
      if (params.excludeThreadId && card.threadId === params.excludeThreadId) {
        return false;
      }
      if (params.excludeCardIds?.has(card.cardId)) return false;
      if (
        params.masteryFilter &&
        params.masteryFilter !== "all" &&
        card.mastery !== params.masteryFilter
      ) {
        return false;
      }
      if (
        conceptNorm &&
        !card.concepts.some((c) => normalizeConceptKey(c) === conceptNorm)
      ) {
        return false;
      }
      return true;
    };

    const lexRanked = Array.from(lexScores.entries())
      .filter(([cid]) => {
        const c = cardById.get(cid);
        return Boolean(c && passes(c));
      })
      .sort((a, b) => b[1] - a[1])
      .slice(0, 18);

    // Channel 2: Optional Float32 BLOB Vector Cosine
    const vecRanked: Array<[string, number]> = [];
    if (params.queryVector && params.queryVector.length > 0) {
      let vecRows: Array<{ card_id: string; vector: Uint8Array }>;
      if (scopedProjectId && params.vectorModelKey) {
        vecRows = this.db
          .prepare(
            `SELECT e.card_id, e.vector
             FROM card_embeddings e
             JOIN cards c ON e.card_id = c.card_id
             WHERE c.project_id = ? AND e.model_key = ?`
          )
          .all(scopedProjectId, params.vectorModelKey) as Array<{
          card_id: string;
          vector: Uint8Array;
        }>;
      } else if (scopedProjectId) {
        vecRows = this.db
          .prepare(
            `SELECT e.card_id, e.vector
             FROM card_embeddings e
             JOIN cards c ON e.card_id = c.card_id
             WHERE c.project_id = ?`
          )
          .all(scopedProjectId) as Array<{
          card_id: string;
          vector: Uint8Array;
        }>;
      } else if (params.vectorModelKey) {
        vecRows = this.db
          .prepare(
            `SELECT e.card_id, e.vector
             FROM card_embeddings e
             WHERE e.model_key = ?`
          )
          .all(params.vectorModelKey) as Array<{
          card_id: string;
          vector: Uint8Array;
        }>;
      } else {
        vecRows = this.db
          .prepare("SELECT card_id, vector FROM card_embeddings")
          .all() as Array<{
          card_id: string;
          vector: Uint8Array;
        }>;
      }

      for (const vr of vecRows) {
        const card = cardById.get(vr.card_id);
        if (!card || !passes(card)) continue;
        const vec = bytesToFloat32(vr.vector);
        if (vec.length !== params.queryVector.length) continue;
        const sim = dotProduct(params.queryVector, vec);
        if (sim >= 0.28) {
          vecRanked.push([vr.card_id, sim]);
        }
      }
      vecRanked.sort((a, b) => b[1] - a[1]);
    }
    const topVec = vecRanked.slice(0, 15);

    // Channel 3: 1-Hop Link & Shared Concept Graph
    const seedIds: string[] = [];
    const seenSeeds = new Set<string>();
    for (const [cid] of lexRanked.slice(0, 4)) {
      if (!seenSeeds.has(cid)) {
        seenSeeds.add(cid);
        seedIds.push(cid);
      }
    }
    for (const [cid] of topVec.slice(0, 4)) {
      if (!seenSeeds.has(cid)) {
        seenSeeds.add(cid);
        seedIds.push(cid);
      }
    }

    const cardsByConcept = new Map<string, Set<string>>();
    for (const c of projectCards) {
      for (const con of c.concepts) {
        const k = normalizeConceptKey(con);
        if (!k) continue;
        let s = cardsByConcept.get(k);
        if (!s) {
          s = new Set();
          cardsByConcept.set(k, s);
        }
        s.add(c.cardId);
      }
    }

    const graphScores = new Map<string, { score: number; hint?: string }>();
    const bumpGraph = (cid: string, delta: number, hint?: string) => {
      if (!cardById.has(cid)) return;
      const cur = graphScores.get(cid);
      if (!cur || delta > cur.score) {
        graphScores.set(cid, {
          score: (cur?.score ?? 0) + delta,
          hint: hint || cur?.hint,
        });
      } else {
        cur.score += delta;
      }
    };

    const queryLower = params.query.trim().toLowerCase();
    const queryToks = tokenize(params.query);
    if (queryLower) {
      const conceptMatchesQuery = (conceptKey: string): boolean => {
        if (/^[a-z0-9_+#.-]{1,3}$/.test(conceptKey)) {
          if (queryToks.includes(conceptKey)) return true;
          const escaped = conceptKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, "i").test(
            queryLower
          );
        }
        return (
          queryLower.includes(conceptKey) ||
          queryToks.some((qt) => qt === conceptKey)
        );
      };

      for (const [cKey, cSet] of cardsByConcept.entries()) {
        if (conceptMatchesQuery(cKey)) {
          const rarity = 1 / Math.log2(2 + cSet.size);
          for (const cid of cSet) {
            bumpGraph(cid, 1.1 * rarity, `相关概念: ${cKey}`);
          }
        }
      }
    }

    const outStmt = this.db.prepare(
      "SELECT target_card_id, relation FROM card_links WHERE source_card_id = ?"
    );
    const inStmt = this.db.prepare(
      "SELECT source_card_id, relation FROM card_links WHERE target_card_id = ?"
    );

    for (const seedId of seedIds) {
      const seedCard = cardById.get(seedId);
      if (!seedCard) continue;

      const outRows = outStmt.all(seedId) as Array<{
        target_card_id: string;
        relation: CardLinkRelation;
      }>;
      for (const r of outRows) {
        const label = RELATION_LABELS[r.relation] || r.relation;
        bumpGraph(
          r.target_card_id,
          1.4,
          `${label} ← ${seedCard.coreQuestion.slice(0, 28)}`
        );
      }

      const inRows = inStmt.all(seedId) as Array<{
        source_card_id: string;
        relation: CardLinkRelation;
      }>;
      for (const r of inRows) {
        const label = RELATION_LABELS[r.relation] || r.relation;
        bumpGraph(
          r.source_card_id,
          1.3,
          `${label} → ${seedCard.coreQuestion.slice(0, 28)}`
        );
      }

      for (const con of seedCard.concepts) {
        const cKey = normalizeConceptKey(con);
        const peers = cardsByConcept.get(cKey);
        if (!peers) continue;
        const rarity = 1 / Math.log2(2 + peers.size);
        for (const peerId of peers) {
          if (peerId !== seedId) {
            bumpGraph(peerId, 0.75 * rarity, `共同概念: ${con}`);
          }
        }
      }
    }

    const graphRanked = Array.from(graphScores.entries())
      .filter(([cid]) => {
        const c = cardById.get(cid);
        return Boolean(c && passes(c));
      })
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, 15);

    // RRF Fusion (k = 60)
    const rrfK = 60;
    const fused = new Map<
      string,
      {
        card: KnowledgeCard;
        score: number;
        via: Set<"lexical" | "vector" | "graph">;
        hint?: string;
      }
    >();

    const addRrf = (
      cid: string,
      rank: number,
      weight: number,
      channel: "lexical" | "vector" | "graph",
      hint?: string
    ) => {
      const card = cardById.get(cid);
      if (!card || !passes(card)) return;
      const inc = weight / (rrfK + rank + 1);
      let entry = fused.get(cid);
      if (!entry) {
        entry = { card, score: 0, via: new Set(), hint };
        fused.set(cid, entry);
      }
      entry.score += inc;
      entry.via.add(channel);
      if (hint && !entry.hint) entry.hint = hint;
    };

    lexRanked.forEach(([cid], i) => addRrf(cid, i, 1.0, "lexical"));
    topVec.forEach(([cid], i) => addRrf(cid, i, 1.1, "vector"));
    graphRanked.forEach(([cid, g], i) =>
      addRrf(cid, i, 0.75, "graph", g.hint)
    );

    const results: RecalledKnowledgeCard[] = [];
    for (const entry of fused.values()) {
      let score = entry.score;
      if (
        entry.card.mastery === "learning" ||
        entry.card.mastery === "shaky"
      ) {
        score *= params.weakCardBoost;
      }
      if (score < params.minScore) continue;
      results.push({
        card: entry.card,
        score,
        matchedVia: Array.from(entry.via),
        relationHint: entry.hint,
      });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, Math.max(1, params.topK));
  }

  traceChain(
    projectId: string,
    queryOrCardId: string,
    depth = 2
  ): ConceptChainResult {
    const cards = this.listCards({ projectId });
    return traceConceptChain(cards, projectId, queryOrCardId, depth);
  }
}
