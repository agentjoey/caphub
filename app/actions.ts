"use server";
import { revalidatePath } from "next/cache";
import type { CapabilityType } from "../lib/analysis/card";
import {
  decide, editSuggestion, ignoreOverlap, requestDeepAnalysis, requestRerun, requestReview, setStatus, softDelete,
  supersedeOverlapTarget, type ActionResult, type CapabilityStatus
} from "../lib/library/actions";
import { askForOwner, chooseForOwner, deleteQuestionForOwner, stopForOwner } from "../lib/library/lens-actions";
import { getLocale } from "../lib/i18n/locale";
import { getRuntime } from "../lib/runtime";
import { wakeWorker } from "../lib/worker/wake";

// Every action here writes a capability or queues a run, i.e. may leave work for the worker (a
// run to claim, a review to do, an embedding gone stale) — so each one also wakes it, since it no
// longer polls while idle (lib/worker/wake.ts). The wake is fire-and-forget and never throws.
function refresh() { revalidatePath("/", "layout"); wakeWorker("web-action"); }

export async function decideAction(id: string, expectedUpdatedAt: string, verdict: "keep" | "discard"): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await decide(getRuntime().pool, { id, expectedUpdatedAt, verdict }, locale); refresh(); return r;
}
export async function editSuggestionAction(id: string, expectedUpdatedAt: string, type: CapabilityType, usage: "integrate" | "reference", tags: string[]): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await editSuggestion(getRuntime().pool, { id, expectedUpdatedAt, type, usage, tags }, locale); refresh(); return r;
}
export async function softDeleteAction(id: string, expectedUpdatedAt: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await softDelete(getRuntime().pool, { id, expectedUpdatedAt }, locale); refresh(); return r;
}
export async function rerunAction(captureId: string): Promise<ActionResult> {
  const locale = await getLocale();
  const { pool, config } = getRuntime();
  const r = await requestRerun(pool, { captureId, pipeline: config.pipeline }, locale); refresh(); return r;
}
export async function deepAnalysisAction(captureId: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await requestDeepAnalysis(getRuntime().pool, { captureId }, locale); refresh(); return r;
}
export async function reviewAction(id: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await requestReview(getRuntime().pool, { id }, locale); refresh(); return r;
}
export async function setStatusAction(id: string, expectedUpdatedAt: string, status: CapabilityStatus, supersededBy: string | null, note: string | null): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await setStatus(getRuntime().pool, { id, expectedUpdatedAt, status, supersededBy, note }, locale); refresh(); return r;
}
export async function ignoreOverlapAction(id: string, expectedUpdatedAt: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await ignoreOverlap(getRuntime().pool, { id, expectedUpdatedAt }, locale); refresh(); return r;
}
export async function supersedeOverlapTargetAction(id: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await supersedeOverlapTarget(getRuntime().pool, { id }, locale); refresh(); return r;
}
// AJ-1853: choose a subject, stop an analysis, ask about a card (lib/library/lens-actions.ts).
export async function chooseCandidateAction(runId: string, option: number | "none"): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await chooseForOwner(getRuntime().pool, { runId, option }, locale); refresh(); return r;
}
export async function stopRunAction(runId: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await stopForOwner(getRuntime().pool, { runId }, locale); refresh(); return r;
}
export async function askCardAction(capabilityId: string, question: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await askForOwner(getRuntime().pool, { capabilityId, question }, locale); refresh(); return r;
}
export async function deleteQuestionAction(questionId: string): Promise<ActionResult> {
  const locale = await getLocale();
  const r = await deleteQuestionForOwner(getRuntime().pool, { questionId }, locale); refresh(); return r;
}
