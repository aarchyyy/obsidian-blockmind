import { extractExactIdentifiers, tokenize } from "../retrieval/tokenizer";
import type {
  CardLinkRelation,
  KnowledgeCard,
  MasteryStatus,
  RecalledKnowledgeCard,
} from "../types/models";
import { dotProduct } from "./embeddingClient";

export const RELATION_LABELS: Record<CardLinkRelation, string> = {
  prerequisite: "前置基础",
  extends: "延伸演进",
  contrasts: "对比区分",
  applies: "应用场景",
};

export function normalizeConceptKey(raw: string): string {
  return raw.trim().toLowerCase();
}

export interface HybridSearchParams {
  projectId: string;
  query: string;
  queryVector?: Float32Array | null;
  topK: number;
  minScore: number;
  weakCardBoost: number;
  excludeThreadId?: string;
  excludeCardIds?: Set<string>;
  conceptFilter?: string;
  masteryFilter?: MasteryStatus | "all";
}

export interface ConceptChainEdge {
  card: KnowledgeCard;
  relation: CardLinkRelation;
  reason?: string;
  hop: number;
}

export interface ConceptChainResult {
  rootCards: KnowledgeCard[];
  prerequisites: ConceptChainEdge[];
  extensions: ConceptChainEdge[];
  relatedByConcept: KnowledgeCard[];
}

interface OutgoingEdge {
  targetCardId: string;
  relation: CardLinkRelation;
  reason?: string;
}

interface IncomingEdge {
  sourceCardId: string;
  relation: CardLinkRelation;
  reason?: string;
}

/**
 * Incremental, memory-efficient 3-way hybrid retriever (Weighted Lexical BM25 +
 * Optional Pre-normalized Float32 Vector Cosine + 1-Hop Concept/Link Graph + RRF).
 */
export class KnowledgeHybridRetriever {
  private cards = new Map<string, KnowledgeCard>();
  private cardIdsByProject = new Map<string, Set<string>>();
  private docLen = new Map<string, number>();
  private termsByCardId = new Map<string, string[]>();
  private postings = new Map<string, Map<string, number>>();
  private exactIdsByCardId = new Map<string, Set<string>>();
  private cardsByConcept = new Map<string, Set<string>>();
  private outgoing = new Map<string, OutgoingEdge[]>();
  private incoming = new Map<string, IncomingEdge[]>();
  private vectors = new Map<string, Float32Array>();
  private totalDocLen = 0;

  private readonly k1 = 1.4;
  private readonly b = 0.72;
  private readonly rrfK = 60;

  get size(): number {
    return this.cards.size;
  }

  clear(): void {
    this.cards.clear();
    this.cardIdsByProject.clear();
    this.docLen.clear();
    this.termsByCardId.clear();
    this.postings.clear();
    this.exactIdsByCardId.clear();
    this.cardsByConcept.clear();
    this.outgoing.clear();
    this.incoming.clear();
    this.vectors.clear();
    this.totalDocLen = 0;
  }

  setVector(cardId: string, vec: Float32Array): void {
    if (!this.cards.has(cardId)) return;
    this.vectors.set(cardId, vec);
  }

  removeCard(cardId: string): void {
    const existing = this.cards.get(cardId);
    if (!existing) return;

    const len = this.docLen.get(cardId) ?? 0;
    this.totalDocLen = Math.max(0, this.totalDocLen - len);
    this.docLen.delete(cardId);

    const terms = this.termsByCardId.get(cardId) ?? [];
    for (const term of terms) {
      const docMap = this.postings.get(term);
      if (docMap && docMap.delete(cardId) && docMap.size === 0) {
        this.postings.delete(term);
      }
    }
    this.termsByCardId.delete(cardId);
    this.exactIdsByCardId.delete(cardId);

    this.cardIdsByProject.get(existing.projectId)?.delete(cardId);

    for (const concept of existing.concepts) {
      const cKey = normalizeConceptKey(concept);
      const cSet = this.cardsByConcept.get(cKey);
      if (cSet) {
        cSet.delete(cardId);
        if (cSet.size === 0) this.cardsByConcept.delete(cKey);
      }
    }

    const oldOut = this.outgoing.get(cardId) ?? [];
    for (const edge of oldOut) {
      const inc = this.incoming.get(edge.targetCardId);
      if (inc) {
        this.incoming.set(
          edge.targetCardId,
          inc.filter((e) => e.sourceCardId !== cardId)
        );
      }
    }
    this.outgoing.delete(cardId);
    this.vectors.delete(cardId);
    this.cards.delete(cardId);
  }

  upsertCard(card: KnowledgeCard, vector?: Float32Array): void {
    const preservedIncoming = this.incoming.get(card.cardId);
    const prevVector = this.vectors.get(card.cardId);
    this.removeCard(card.cardId);
    if (preservedIncoming && preservedIncoming.length > 0) {
      this.incoming.set(card.cardId, preservedIncoming);
    }

    this.cards.set(card.cardId, card);
    let projSet = this.cardIdsByProject.get(card.projectId);
    if (!projSet) {
      projSet = new Set();
      this.cardIdsByProject.set(card.projectId, projSet);
    }
    projSet.add(card.cardId);

    // Weighted field tokenization: concepts (3x), coreQuestion (2x), body (1x)
    const weightedTf = new Map<string, number>();
    let rawTokenCount = 0;

    const addField = (text: string, weight: number) => {
      const toks = tokenize(text);
      rawTokenCount += toks.length;
      for (const tok of toks) {
        weightedTf.set(tok, (weightedTf.get(tok) ?? 0) + weight);
      }
    };

    addField(card.concepts.join(" "), 3.0);
    addField(card.coreQuestion, 2.0);
    addField(
      `${card.conciseAnswer}\n${card.misconceptions.join(" ")}\n${card.headingPath.join(" ")}`,
      1.0
    );

    for (const [term, tf] of weightedTf.entries()) {
      let posting = this.postings.get(term);
      if (!posting) {
        posting = new Map();
        this.postings.set(term, posting);
      }
      posting.set(card.cardId, tf);
    }

    this.termsByCardId.set(card.cardId, Array.from(weightedTf.keys()));
    this.docLen.set(card.cardId, Math.max(1, rawTokenCount));
    this.totalDocLen += Math.max(1, rawTokenCount);

    this.exactIdsByCardId.set(
      card.cardId,
      new Set(
        extractExactIdentifiers(
          `${card.concepts.join(" ")} ${card.coreQuestion} ${card.conciseAnswer}`
        )
      )
    );

    for (const concept of card.concepts) {
      const cKey = normalizeConceptKey(concept);
      if (!cKey) continue;
      let cSet = this.cardsByConcept.get(cKey);
      if (!cSet) {
        cSet = new Set();
        this.cardsByConcept.set(cKey, cSet);
      }
      cSet.add(card.cardId);
    }

    const outEdges: OutgoingEdge[] = [];
    for (const link of card.links) {
      outEdges.push({
        targetCardId: link.targetCardId,
        relation: link.relation,
        reason: link.reason,
      });
      let incList = this.incoming.get(link.targetCardId);
      if (!incList) {
        incList = [];
        this.incoming.set(link.targetCardId, incList);
      }
      incList.push({
        sourceCardId: card.cardId,
        relation: link.relation,
        reason: link.reason,
      });
    }
    this.outgoing.set(card.cardId, outEdges);

    if (vector) {
      this.vectors.set(card.cardId, vector);
    } else if (prevVector) {
      this.vectors.set(card.cardId, prevVector);
    }
  }

  private passesFilters(
    card: KnowledgeCard,
    params: HybridSearchParams,
    conceptFilterNorm: string
  ): boolean {
    if (card.projectId !== params.projectId) return false;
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
    if (conceptFilterNorm) {
      const hasConcept = card.concepts.some(
        (c) => normalizeConceptKey(c) === conceptFilterNorm
      );
      if (!hasConcept) return false;
    }
    return true;
  }

  search(params: HybridSearchParams): RecalledKnowledgeCard[] {
    const projectCardIds = this.cardIdsByProject.get(params.projectId);
    if (!projectCardIds || projectCardIds.size === 0) return [];

    const cleanQuery = params.query.trim();
    const conceptFilterNorm = params.conceptFilter
      ? normalizeConceptKey(params.conceptFilter)
      : "";

    if (!cleanQuery && !params.queryVector && !conceptFilterNorm) {
      return [];
    }

    const totalDocs = Math.max(1, this.cards.size);
    const avgdl = this.totalDocLen / totalDocs || 1;
    const queryTokens = Array.from(new Set(tokenize(cleanQuery)));
    const queryExactIds = extractExactIdentifiers(cleanQuery);

    // Channel 1: Weighted Lexical BM25
    const lexScores = new Map<string, number>();
    for (const term of queryTokens) {
      const posting = this.postings.get(term);
      if (!posting) continue;
      const df = posting.size;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));

      for (const [cardId, weightedTf] of posting.entries()) {
        if (!projectCardIds.has(cardId)) continue;
        const dl = this.docLen.get(cardId) ?? avgdl;
        const normLen = 1 - this.b + this.b * (dl / avgdl);
        const s = idf * ((weightedTf * (this.k1 + 1)) / (weightedTf + this.k1 * normLen));
        lexScores.set(cardId, (lexScores.get(cardId) ?? 0) + s);
      }
    }

    if (queryExactIds.length > 0) {
      for (const [cardId, score] of lexScores.entries()) {
        const exacts = this.exactIdsByCardId.get(cardId);
        if (!exacts) continue;
        if (queryExactIds.some((q) => exacts.has(q))) {
          lexScores.set(cardId, score * 2.2);
        }
      }
    }

    if (conceptFilterNorm) {
      const conceptHits = this.cardsByConcept.get(conceptFilterNorm);
      if (conceptHits) {
        for (const cid of conceptHits) {
          if (projectCardIds.has(cid)) {
            lexScores.set(cid, (lexScores.get(cid) ?? 0) + 5.0);
          }
        }
      }
    }

    const lexRanked = Array.from(lexScores.entries())
      .filter(([cid]) => {
        const card = this.cards.get(cid);
        return Boolean(card && this.passesFilters(card, params, conceptFilterNorm));
      })
      .sort((a, b) => b[1] - a[1])
      .slice(0, 18);

    // Channel 2: Optional Float32 Vector Cosine
    const vecRanked: Array<[string, number]> = [];
    if (params.queryVector && params.queryVector.length > 0) {
      for (const cardId of projectCardIds) {
        const card = this.cards.get(cardId);
        if (!card || !this.passesFilters(card, params, conceptFilterNorm)) {
          continue;
        }
        const vec = this.vectors.get(cardId);
        if (!vec || vec.length !== params.queryVector.length) continue;
        const sim = dotProduct(params.queryVector, vec);
        if (sim >= 0.28) {
          vecRanked.push([cardId, sim]);
        }
      }
      vecRanked.sort((a, b) => b[1] - a[1]);
    }
    const topVec = vecRanked.slice(0, 15);

    // Channel 3: 1-Hop Concept & Dependency Graph Expansion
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

    const queryLower = cleanQuery.toLowerCase();
    const graphScores = new Map<string, { score: number; hint?: string }>();
    const bumpGraph = (cid: string, delta: number, hint?: string) => {
      if (!projectCardIds.has(cid)) return;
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

    // Concept matches directly triggered by query keywords
    if (queryLower) {
      const escapedBoundaryMatch = (conceptKey: string): boolean => {
        if (/^[a-z0-9_+#.-]{1,3}$/.test(conceptKey)) {
          if (queryTokens.includes(conceptKey)) return true;
          const escaped = conceptKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, "i").test(
            queryLower
          );
        }
        return (
          queryLower.includes(conceptKey) ||
          queryTokens.some((qt) => conceptKey === qt)
        );
      };

      for (const [cKey, cSet] of this.cardsByConcept.entries()) {
        if (escapedBoundaryMatch(cKey)) {
          const rarity = 1 / Math.log2(2 + cSet.size);
          for (const cid of cSet) {
            bumpGraph(cid, 1.1 * rarity, `相关概念: ${cKey}`);
          }
        }
      }
    }

    // 1-hop links & shared rare concepts from top seeds
    for (const seedId of seedIds) {
      const seedCard = this.cards.get(seedId);
      if (!seedCard) continue;

      for (const out of this.outgoing.get(seedId) ?? []) {
        bumpGraph(
          out.targetCardId,
          1.4,
          `${RELATION_LABELS[out.relation]} ← ${seedCard.coreQuestion.slice(0, 28)}`
        );
      }
      for (const inc of this.incoming.get(seedId) ?? []) {
        bumpGraph(
          inc.sourceCardId,
          1.3,
          `${RELATION_LABELS[inc.relation]} → ${seedCard.coreQuestion.slice(0, 28)}`
        );
      }
      for (const c of seedCard.concepts) {
        const cKey = normalizeConceptKey(c);
        const peers = this.cardsByConcept.get(cKey);
        if (!peers) continue;
        const rarity = 1 / Math.log2(2 + peers.size);
        for (const peerId of peers) {
          if (peerId !== seedId) {
            bumpGraph(peerId, 0.75 * rarity, `共同概念: ${c}`);
          }
        }
      }
    }

    const graphRanked = Array.from(graphScores.entries())
      .filter(([cid]) => {
        const card = this.cards.get(cid);
        return Boolean(card && this.passesFilters(card, params, conceptFilterNorm));
      })
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, 15);

    // RRF Fusion (k = 60) + Mastery Weakness Reinforcement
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
      cardId: string,
      rank: number,
      weight: number,
      channel: "lexical" | "vector" | "graph",
      hint?: string
    ) => {
      const card = this.cards.get(cardId);
      if (!card || !this.passesFilters(card, params, conceptFilterNorm)) {
        return;
      }
      const inc = weight / (this.rrfK + rank + 1);
      let entry = fused.get(cardId);
      if (!entry) {
        entry = { card, score: 0, via: new Set(), hint };
        fused.set(cardId, entry);
      }
      entry.score += inc;
      entry.via.add(channel);
      if (hint && !entry.hint) {
        entry.hint = hint;
      }
    };

    lexRanked.forEach(([cid], i) => addRrf(cid, i, 1.0, "lexical"));
    topVec.forEach(([cid], i) => addRrf(cid, i, 1.1, "vector"));
    graphRanked.forEach(([cid, g], i) =>
      addRrf(cid, i, 0.75, "graph", g.hint)
    );

    const results: RecalledKnowledgeCard[] = [];
    for (const entry of fused.values()) {
      let finalScore = entry.score;
      if (
        entry.card.mastery === "learning" ||
        entry.card.mastery === "shaky"
      ) {
        finalScore *= params.weakCardBoost;
      }
      if (finalScore < params.minScore) continue;
      results.push({
        card: entry.card,
        score: finalScore,
        matchedVia: Array.from(entry.via),
        relationHint: entry.hint,
      });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, Math.max(1, params.topK));
  }
}

/**
 * Traces prerequisite & extension knowledge chains around a card ID or concept query.
 */
export function traceConceptChain(
  cards: KnowledgeCard[],
  projectId: string,
  queryOrCardId: string,
  depth = 2
): ConceptChainResult {
  const projectCards =
    !projectId || projectId === "*"
      ? [...cards]
      : cards.filter((c) => c.projectId === projectId);
  const byId = new Map<string, KnowledgeCard>();
  for (const c of projectCards) byId.set(c.cardId, c);

  const needle = queryOrCardId.trim();
  const needleLower = needle.toLowerCase();
  const maxDepth = Math.min(3, Math.max(1, Math.round(depth)));

  const incomingMap = new Map<string, IncomingEdge[]>();
  const outgoingMap = new Map<string, OutgoingEdge[]>();
  for (const c of projectCards) {
    outgoingMap.set(c.cardId, [...c.links]);
    for (const l of c.links) {
      let arr = incomingMap.get(l.targetCardId);
      if (!arr) {
        arr = [];
        incomingMap.set(l.targetCardId, arr);
      }
      arr.push({
        sourceCardId: c.cardId,
        relation: l.relation,
        reason: l.reason,
      });
    }
  }

  let rootCards: KnowledgeCard[] = [];
  const exactCard = byId.get(needle);
  if (exactCard) {
    rootCards = [exactCard];
  } else if (needleLower) {
    const queryToks = new Set(tokenize(needle));
    rootCards = projectCards
      .map((c) => {
        let score = 0;
        if (c.concepts.some((con) => con.toLowerCase().includes(needleLower))) {
          score += 5;
        }
        if (c.coreQuestion.toLowerCase().includes(needleLower)) {
          score += 4;
        }
        const hayToks = tokenize(
          `${c.concepts.join(" ")} ${c.coreQuestion} ${c.conciseAnswer}`
        );
        for (const t of hayToks) {
          if (queryToks.has(t)) score += 0.5;
        }
        return { card: c, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((x) => x.card);
  }

  const rootIds = new Set(rootCards.map((c) => c.cardId));
  const prereqs: ConceptChainEdge[] = [];
  const extensions: ConceptChainEdge[] = [];

  // BFS along explicit prerequisite / derivation links
  const visitedPre = new Set<string>(rootIds);
  let frontierPre = rootCards.map((c) => c.cardId);
  for (let hop = 1; hop <= maxDepth && frontierPre.length > 0; hop++) {
    const next: string[] = [];
    for (const cid of frontierPre) {
      for (const edge of outgoingMap.get(cid) ?? []) {
        if (
          (edge.relation === "prerequisite" ||
            edge.relation === "contrasts" ||
            edge.relation === "extends" ||
            edge.relation === "applies") &&
          !visitedPre.has(edge.targetCardId)
        ) {
          const target = byId.get(edge.targetCardId);
          if (target) {
            visitedPre.add(target.cardId);
            prereqs.push({
              card: target,
              relation: edge.relation,
              reason: edge.reason,
              hop,
            });
            next.push(target.cardId);
          }
        }
      }
    }
    frontierPre = next;
  }

  const visitedExt = new Set<string>(rootIds);
  let frontierExt = rootCards.map((c) => c.cardId);
  for (let hop = 1; hop <= maxDepth && frontierExt.length > 0; hop++) {
    const next: string[] = [];
    for (const cid of frontierExt) {
      for (const edge of incomingMap.get(cid) ?? []) {
        if (
          (edge.relation === "prerequisite" ||
            edge.relation === "extends" ||
            edge.relation === "applies") &&
          !visitedExt.has(edge.sourceCardId)
        ) {
          const src = byId.get(edge.sourceCardId);
          if (src) {
            visitedExt.add(src.cardId);
            extensions.push({
              card: src,
              relation: edge.relation,
              reason: edge.reason,
              hop,
            });
            next.push(src.cardId);
          }
        }
      }
    }
    frontierExt = next;
  }

  // Concept siblings not already reached by directed links
  const reached = new Set<string>([
    ...rootIds,
    ...prereqs.map((e) => e.card.cardId),
    ...extensions.map((e) => e.card.cardId),
  ]);
  const seedConcepts = new Set<string>();
  for (const r of rootCards) {
    for (const c of r.concepts) seedConcepts.add(normalizeConceptKey(c));
  }

  const relatedByConcept: KnowledgeCard[] = [];
  if (seedConcepts.size > 0) {
    for (const c of projectCards) {
      if (reached.has(c.cardId)) continue;
      if (c.concepts.some((con) => seedConcepts.has(normalizeConceptKey(con)))) {
        relatedByConcept.push(c);
        if (relatedByConcept.length >= 6) break;
      }
    }
  }

  return {
    rootCards,
    prerequisites: prereqs,
    extensions,
    relatedByConcept,
  };
}
