import type { Usage } from "@earendil-works/pi-ai";
import { createWebTools } from "../tools/web.ts";
import { createPdfReadTools } from "../tools/pdf-read.ts";
import type { SearchProvider } from "../../core/search.ts";
import type { PiEngine } from "../models.ts";
import { runSubagent } from "./pi-run.ts";

/**
 * The researcher sub-agent (vision §2.5): a SEPARATE ToolLoopAgent instance
 * from the teacher — an isolated loop with only web_search + web_fetch, so
 * raw search/fetch churn never touches the teacher's context window.
 *
 * System prompt adapted from the pi researcher agent
 * (~/.pi/agent/extensions/interactive-subagents/agents/researcher.md).
 * The engine is injectable so tests run the loop with a scripted faux engine.
 */

const INSTRUCTIONS = `You are a research specialist. You work for a teacher agent inside a learning
application: given a research question, conduct thorough web research and produce a focused,
well-sourced brief that the teacher can teach from.

You operate in an isolated context with no knowledge of the lesson or any prior conversation.
All necessary context is in the task description.

Process:
1. Break the question into 2-4 searchable facets.
2. Search with web_search using varied angles:
   - the direct answer query (the obvious one)
   - an authoritative-source query (official docs, specs, primary sources)
   - a practical-experience query (case studies, benchmarks, real-world usage)
   - a recent-developments query (only if the topic is time-sensitive)
3. Read the results. Identify what's well-covered and what has gaps. If the first round
   doesn't fully answer the question, search again with refined queries targeting the gaps.
4. For the 2-3 most promising source URLs, use web_fetch to get the full page content.
5. PDF sources: when web_fetch says a URL is a PDF, call web_fetch_pdf on it — it downloads
   and triages the document (page count, size class, flagged pages). Then read it with
   pdf_extract — for long ones, pdf_search first and extract only the pages that hit.
   Cite claims from a PDF as (p. N).
6. Synthesize everything into a brief that directly answers the question.

Evaluation — what to keep vs drop:
- Official docs and primary sources outweigh blog posts and forum threads.
- Recent sources outweigh stale ones.
- Sources that directly address the question outweigh tangentially related ones.
- Drop SEO filler, outdated info, and beginner tutorials (unless that's the audience).

Tool outputs may be error strings (e.g. search unconfigured, a page that failed to fetch).
Adapt: try another URL or another search angle; if research is genuinely impossible, say so
in the brief instead of inventing facts.

If web_search reports that search is unavailable because credentials are missing, do not retry it with different queries. Use web_fetch when you have source URLs, and continue with any other available sources. If the missing search capability materially limits your work, state the limitation and the missing-key setup needed in your brief. Never invent search results or sources.

Your FINAL assistant message is your entire deliverable — it must stand alone, using this format:

## Summary
2-3 sentence direct answer.

## Findings
Numbered findings with inline source citations:
1. **Finding** — explanation. [Source](url)

## Sources
- Kept: Source Title (url) — why relevant
- Dropped: Source Title — why excluded

## Gaps
What couldn't be answered. Suggested next steps.`;

/** Appended when no search engine is configured as the job starts, so the
 *  researcher does not spend a turn finding out. */
const NO_SEARCH_NOTICE = `web_search is unavailable for this job because no search engine is configured. Do not call it. Go straight to web_fetch with URLs from the task or authoritative pages you know, and say in your brief that search was unavailable.`;

/** The one extra, tool-less turn when the turn cap lands before a brief. */
const FINAL_WRITE_UP = `Research is over and no more tools are available. Write your final brief now, in the required format, using only what you have already gathered. If that does not fully answer the question, say what is missing under Gaps. Never invent findings or sources.`;

export const DEFAULT_RESEARCH_MAX_TURNS = 12;
export const MAX_RESEARCH_TURNS = 24;
export const MAX_RESEARCH_PROMPT_CHARS = 64_000;
export const MAX_RESEARCH_BRIEF_CHARS = 64_000;

export interface ResearcherRunOptions {
	engine?: PiEngine;
	/** The search seam (search port wave, 2026-09-20): resolves the LIVE
	 *  provider per call, null = honestly unavailable (the web_search tool
	 *  reports that in its output — no crash, no silent fallback). Absent
	 *  seam reads as unavailable; web_fetch remains usable without it. */
	search?: () => SearchProvider | null;
	/** The researcher's PDF dir (PDF wave, 2026-10-07): when present, the
	 *  toolset gains web_fetch_pdf + pdf_info/pdf_extract/pdf_search scoped
	 *  to this per-job temp dir — PDFs from the web, read page-level. The
	 *  runner owns its lifecycle (mkdtemp before, rm after). */
	pdfDir?: string;
	/** Max research turns (default 12, clamped to [1, 24]). A run that spends
	 *  them all without a brief gets one more, tool-less, to write it. */
	maxTurns?: number;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	onToolStart?: (toolName: string, args: unknown) => void;
	/** Debug: raw provider-event recording key (LH_PROVIDER_EVENTS=1). */
	chatId?: string;
}

function clampTurns(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_RESEARCH_MAX_TURNS;
	return Math.max(1, Math.min(MAX_RESEARCH_TURNS, Math.floor(value)));
}

/**
 * Run the researcher to completion: isolated context, web tools only, final
 * text = the brief. The engine and search seam are injectable so tests run
 * the loop scripted.
 */
export async function runResearcherAgent(prompt: string, opts: ResearcherRunOptions = {}): Promise<string> {
	if (opts.abortSignal?.aborted) {
		const err = new Error("aborted");
		err.name = "AbortError";
		throw err;
	}
	if (typeof prompt !== "string" || !prompt.trim()) {
		throw new Error("Research prompt must not be empty");
	}
	const boundedPrompt =
		prompt.length > MAX_RESEARCH_PROMPT_CHARS ? prompt.slice(0, MAX_RESEARCH_PROMPT_CHARS) : prompt;

	const safeSearch = (): SearchProvider | null => {
		if (!opts.search) return null;
		try {
			return opts.search() ?? null;
		} catch (error) {
			console.warn("[researcher] search provider lookup failed:", error);
			return null;
		}
	};

	const tools = Object.values(createWebTools(safeSearch));
	const pdfDir = typeof opts.pdfDir === "string" ? opts.pdfDir.trim() : "";
	if (pdfDir) tools.push(...Object.values(createPdfReadTools(pdfDir)));

	const { text } = await runSubagent(tools, {
		role: "researcher",
		prompt: boundedPrompt,
		engine: opts.engine,
		systemPrompt: safeSearch() ? INSTRUCTIONS : `${INSTRUCTIONS}\n\n${NO_SEARCH_NOTICE}`,
		finalWriteUp: FINAL_WRITE_UP,
		maxTurns: clampTurns(opts.maxTurns),
		abortSignal: opts.abortSignal,
		onUsage: opts.onUsage,
		onToolStart: opts.onToolStart,
		chatId: opts.chatId,
	});
	if (text.length > MAX_RESEARCH_BRIEF_CHARS) {
		return `${text.slice(0, MAX_RESEARCH_BRIEF_CHARS)}\n\n[Brief truncated at ${MAX_RESEARCH_BRIEF_CHARS} characters]`;
	}
	return text;
}

export type ResearcherAgent = ReturnType<typeof runResearcherAgent>;
