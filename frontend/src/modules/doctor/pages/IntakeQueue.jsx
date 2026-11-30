import React, { useEffect, useRef, useState } from "react";
import DoctorSidebar from "../components/DoctorSidebar";

import {
  AlertTriangle,
  ClipboardList,
  X,
  Loader2,
  Pill,
  ShieldAlert,
  CheckCircle2,
  Trash2,
  History,
  Clock,
} from "lucide-react";
import {
  getIntakeQueue,
  getIntakeSessionDetail,
  completeIntakeSession,
  removeIntakeSession,
  getIntakeQueueHistory,
} from "../../../api/doctorPatients";
import AppHeader from "../../../components/common/AppHeader";
import { usePolling } from "../../../hooks/usePolling";
import { formatDateTime } from "../../../utils/dateFormat";

// Module A (Conversational History Engine) — DOCTOR-facing priority queue,
// its own page/sidebar entry (moved out of DoctorDashboard.jsx per request).
// Sessions already arrive sorted priority desc / created_at asc from the
// server (GET /api/doctor-patients/intake-queue) — not re-sorted here.
// Clicking a row opens the structured summary (structured_history) for
// that session via GET /api/doctor-patients/intake-queue/:sessionId.

// SOCRATES ordering + labels. NOT the list of what gets rendered — see the
// "Dynamic field rendering" note below. This only says how to word and
// order the fields we know about; anything captured that isn't listed here
// still renders, it just sorts after these and gets a humanized label.
// Wording is plain-language rather than clinical shorthand (Site, Character,
// Radiation, etc.) so a patient/doctor reading this screen doesn't need to
// already know what SOCRATES stands for to understand each box.
const HPI_FIELD_LABELS = [
  ["site", "Location"],
  ["onset", "When it started"],
  ["character", "What it feels like"],
  ["radiation", "Spreads to"],
  ["associated_symptoms", "Other symptoms"],
  ["timing", "Pattern"],
  ["exacerbating_relieving", "What makes it better or worse"],
  ["severity", "Severity (1–10)"],
];

// Curated order + wording for drug_allergy, same role as HPI_FIELD_LABELS.
// dietary_preference is deliberately NOT listed here — see NON_ANSWER_KEYS
// below, which suppresses it outright rather than giving it a curated label.
const DRUG_ALLERGY_FIELD_LABELS = [
  ["current_medications", "Current Medications"],
  ["allergies", "Known Allergies"],
  ["notes", "Notes"],
];

// ─────────────────────────────────────────────────────────────────────────
// Dynamic field rendering.
//
// The label tables above are ORDERING AND LABEL HINTS, not the list of what
// gets displayed. The modal used to iterate them directly, which meant the
// summary showed exactly the fields someone had remembered to list here —
// anything the intake captured but this file didn't know about was silently
// invisible to the doctor, with no error and nothing on screen to hint that
// an answer existed. That is a bad failure mode for a clinical summary: a
// doctor cannot tell the difference between "the patient wasn't asked" and
// "the answer exists but this screen drops it".
//
// So rendering now works the other way round: iterate what the SESSION
// actually contains, and use these tables only to decide order and wording.
// Known fields keep their curated label and position; unknown ones still
// appear (at the end, with a humanized label) rather than disappearing.
// ─────────────────────────────────────────────────────────────────────────

// Keys to never render as their own box here, either because they're
// state-machine bookkeeping rather than a patient answer (section, red_flag,
// red_flag_reason), or because this summary intentionally doesn't need a
// dedicated box for them: dietary_preference, by request — an allergy to a
// food already names veg/non-veg in the Known Allergies box (e.g. "Non-veg
// food"), so a second "Diet: Non-vegetarian" box next to it is redundant, and
// this is suppressed unconditionally rather than only when it duplicates an
// allergy, per that request.
const NON_ANSWER_KEYS = new Set(["section", "red_flag", "red_flag_reason", "dietary_preference"]);

// "work_stress_pattern" -> "Work Stress Pattern". Fallback only — a curated
// label from the tables above always wins when one exists.
function humanizeFieldKey(key) {
  return String(key)
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

// True when a captured value is worth showing. Explicit false/0 count as
// answers; only null/undefined/""/[] mean "nothing was captured".
function hasAnswer(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim() !== "";
  return true;
}

// Fields where an EMPTY array is itself a real, complete answer ("asked,
// patient said nothing else") — the backend's own convention for
// hpi.associated_symptoms (see intakeService.js's hpiComplete()/
// capturedFieldKeys(), which both accept Array.isArray(v) with no
// length check). hasAnswer() above intentionally treats [] as "nothing to
// show" for every OTHER field (a genuinely blank multi-select), so this
// field needs its own carve-out rather than changing hasAnswer() globally.
//
// Without this, the summary silently omitted Associated Symptoms whenever
// the patient's answer was "nothing else" — indistinguishable on screen
// from the question never having been asked at all, which is exactly the
// ambiguity the modal's dynamic-iteration rewrite was meant to eliminate
// (live repro: session ec90922d-2d6e-45c7-a771-cb6ba294def3 — asked and
// correctly answered "nothing else", card never appeared, jumped straight
// from Radiation to Timing).
const EMPTY_ARRAY_IS_AN_ANSWER = new Set(["associated_symptoms"]);

/**
 * Orders an object's answered fields for display: fields named in
 * `labelPairs` first, in that order, then any remaining answered fields the
 * table didn't know about.
 *
 * @param {object} obj    the captured section from structured_history
 * @param {Array}  labelPairs  [[key, label], ...] curated order + wording
 * @param {Set<string>} [excludeKeys] - keys to skip even though they have a
 *   value — used for hpi.site/hpi.radiation on a systemic complaint (see
 *   structured_history.hpi_na_fields): those fields hold a real string
 *   internally (the backend's own "not applicable" bookkeeping marker, kept
 *   so its conversation state machine can tell the section is complete),
 *   but that marker was never an answer the PATIENT gave, so it must not
 *   render as if it were one.
 * @returns {Array<{key, label, value}>}
 */
function orderedAnsweredFields(obj, labelPairs, excludeKeys) {
  if (!obj || typeof obj !== "object") return [];
  const labels = new Map(labelPairs);
  const out = [];
  const isAnswered = (key, value) =>
    !excludeKeys?.has(key) &&
    (hasAnswer(value) || (EMPTY_ARRAY_IS_AN_ANSWER.has(key) && Array.isArray(value)));

  for (const [key, label] of labelPairs) {
    if (isAnswered(key, obj[key])) out.push({ key, label, value: obj[key] });
  }
  for (const key of Object.keys(obj)) {
    if (labels.has(key) || NON_ANSWER_KEYS.has(key)) continue;
    if (isAnswered(key, obj[key])) out.push({ key, label: humanizeFieldKey(key), value: obj[key] });
  }
  return out;
}

function formatFieldValue(value) {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(", ") : "None reported";
  }
  if (value === null || value === undefined || value === "") {
    return "Not captured";
  }
  return String(value);
}

function PageHeader({ count, isLoading, view, onChangeView }) {
  return (
    <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-4 mb-6">
      <div>
        <h2 className="text-2xl md:text-3xl font-bold text-slate-900 mb-1 flex items-center gap-2">
          <ClipboardList className="text-blue-600" size={26} />
          Intake Queue
        </h2>
        <p className="text-slate-500">
          {view === "queue"
            ? "Patient visit intakes from your linked patients — flagged sessions sort to the top. Click a patient to see their structured summary."
            : "Sessions you've marked Completed or Removed, and sessions whose access ended before you reviewed them."}
        </p>
      </div>
      {!isLoading && (
        <span className="text-sm text-slate-400">
          {count} session{count === 1 ? "" : "s"}
        </span>
      )}
    </div>
  );
}

function ViewTabs({ view, onChangeView }) {
  const tabs = [
    { key: "queue", label: "Active Queue", icon: ClipboardList },
    { key: "history", label: "History", icon: History },
  ];
  return (
    <div className="flex items-center gap-2 mb-6 border-b border-slate-200">
      {tabs.map(({ key, label, icon: Icon }) => (
        <button
          key={key}
          type="button"
          onClick={() => onChangeView(key)}
          className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-semibold border-b-2 -mb-px transition-colors ${
            view === key
              ? "border-blue-600 text-blue-700"
              : "border-transparent text-slate-500 hover:text-slate-700"
          }`}
        >
          <Icon size={15} />
          {label}
        </button>
      ))}
    </div>
  );
}

// Renders one group's rows. Split out of IntakeQueueList so the "In
// Progress" and "Ready for Review" sections (see IntakeQueueList below)
// share identical row markup instead of two copies drifting apart.
function IntakeQueueRows({ sessions, onSelect, onComplete, onRemove, actioningId }) {
  return (
    <ul className="divide-y divide-slate-100">
      {sessions.map((s) => {
        const isActioning = actioningId === s.session_id;
        return (
          <li key={s.session_id}>
                <div
                  className={`w-full flex items-center justify-between gap-4 px-5 py-4 transition-colors hover:bg-slate-50 ${
                    s.priority === "flagged" ? "bg-red-50/40 hover:bg-red-50/70" : ""
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelect(s.session_id)}
                    className="flex items-center gap-3 min-w-0 flex-1 text-left"
                  >
                    {s.priority === "flagged" && (
                      <span className="shrink-0 w-9 h-9 rounded-lg bg-red-100 text-red-600 flex items-center justify-center">
                        <AlertTriangle size={17} />
                      </span>
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate">
                        {s.patient_name}
                        {s.priority === "flagged" && (
                          <span className="ml-2 text-xs font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700 align-middle">
                            Flagged{s.red_flag_reason ? `: ${s.red_flag_reason}` : ""}
                          </span>
                        )}
                      </p>
                      <p className="text-sm text-slate-500 truncate flex items-center gap-2">
                        <span className="truncate">{s.chief_complaint || "No chief complaint recorded yet"}</span>
                      </p>
                    </div>
                  </button>

                  <div className="shrink-0 flex items-center gap-3">
                    <div className="text-right">
                      <span
                        className={`inline-block text-xs font-medium px-2.5 py-1 rounded-full ${
                          s.status === "completed"
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-blue-50 text-blue-700"
                        }`}
                      >
                        {s.status === "completed" ? "Completed" : "In progress"}
                      </span>
                      <p className="text-xs text-slate-400 mt-1">{formatDateTime(s.created_at, { withYear: false })}</p>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        title="Mark as completed"
                        disabled={isActioning}
                        onClick={(e) => {
                          e.stopPropagation();
                          onComplete(s.session_id);
                        }}
                        className="flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-emerald-200 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      >
                        {isActioning ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
                        Complete
                      </button>
                      <button
                        type="button"
                        title="Remove from queue"
                        disabled={isActioning}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemove(s.session_id);
                        }}
                        className="flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-600 bg-white hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      >
                        {isActioning ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                        Remove
                      </button>
                    </div>
                  </div>
                </div>
          </li>
        );
      })}
    </ul>
  );
}

// Active Queue is split into two groups rather than one flat list (Issue
// #1 — the queue used to filter to status === "completed" only, which hid
// every in_progress session, including flagged ones, from the doctor until
// the patient finished answering — defeating the whole point of the
// mid-session red-flag alert). Both groups come from the SAME
// doctor_action IS NULL result the backend already returns; this only
// regroups by status, it does not refetch or re-scope anything.
function IntakeQueueList({ sessions, isLoading, error, onRetry, onSelect, onComplete, onRemove, actioningId }) {
  if (error) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
        <span>
          {error}
          <span className="block text-xs text-red-600">We will keep trying in the background.</span>
        </span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100"
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
        <div className="px-5 py-6 text-sm text-slate-400">Loading intake sessions…</div>
      </div>
    );
  }

  if (sessions.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
        <div className="px-5 py-6 text-sm text-slate-400">
          No patient intake sessions yet. A session reaches this queue once a patient you're linked to starts "Start Visit Intake" — a walk-in can link themselves by entering your daily check-in code at the start of their intake.
        </div>
      </div>
    );
  }

  const inProgress = sessions.filter((s) => s.status !== "completed");
  const readyForReview = sessions.filter((s) => s.status === "completed");
  const rowProps = { onSelect, onComplete, onRemove, actioningId };

  return (
    <div className="space-y-6">
      {inProgress.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-slate-600 mb-2 flex items-center gap-2">
            In Progress
            <span className="text-xs font-medium text-slate-400">
              patient is still answering — flagged sessions need attention now
            </span>
          </h3>
          <div className="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
            <IntakeQueueRows sessions={inProgress} {...rowProps} />
          </div>
        </div>
      )}

      {readyForReview.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold text-slate-600 mb-2">Ready for Review</h3>
          <div className="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
            <IntakeQueueRows sessions={readyForReview} {...rowProps} />
          </div>
        </div>
      )}
    </div>
  );
}

function IntakeHistoryList({ history, isLoading, error, onSelect }) {
  if (error) {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
        {error}
      </div>
    );
  }

  return (
    <div className="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
      {isLoading ? (
        <div className="px-5 py-6 text-sm text-slate-400">Loading history…</div>
      ) : history.length === 0 ? (
        <div className="px-5 py-6 text-sm text-slate-400">
          No completed, removed or expired sessions yet. Actions you take from the Active Queue tab show up here, and so do sessions whose access ended before you reviewed them.
        </div>
      ) : (
        <ul className="divide-y divide-slate-100">
          {history.map((h) => {
            // An expired row is a session the patient's access ended before the doctor reviewed it.
            // It carries no clinical text and cannot be opened: the doctor no longer has access.
            const expired = h.action === "expired";
            const completed = h.action === "completed";
            return (
              <li
                key={h.session_id}
                onClick={expired ? undefined : () => onSelect?.(h.session_id)}
                className={`flex items-center justify-between gap-4 px-5 py-4 transition-colors ${
                  expired ? "" : "cursor-pointer hover:bg-slate-50"
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className={`shrink-0 w-9 h-9 rounded-lg flex items-center justify-center ${
                      completed
                        ? "bg-emerald-100 text-emerald-600"
                        : expired
                          ? "bg-amber-100 text-amber-600"
                          : "bg-slate-100 text-slate-500"
                    }`}
                  >
                    {completed ? <CheckCircle2 size={17} /> : expired ? <Clock size={17} /> : <Trash2 size={17} />}
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 truncate">{h.patient_name}</p>
                    <p className="text-sm text-slate-500 truncate flex items-center gap-2">
                      {expired ? (
                        <>
                          <span className="truncate">Access ended before this was reviewed</span>
                          {h.priority === "flagged" && (
                            <span className="shrink-0 inline-flex items-center gap-1 text-xs font-medium text-red-600">
                              <AlertTriangle size={12} /> Flagged
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="truncate">{h.chief_complaint || "No chief complaint recorded"}</span>
                      )}
                    </p>
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <span
                    className={`inline-block text-xs font-medium px-2.5 py-1 rounded-full ${
                      completed
                        ? "bg-emerald-50 text-emerald-700"
                        : expired
                          ? "bg-amber-50 text-amber-700"
                          : "bg-slate-100 text-slate-600"
                    }`}
                  >
                    {completed ? "Completed" : expired ? "Expired" : "Removed"}
                  </span>
                  <p className="text-xs text-slate-400 mt-1">{formatDateTime(h.acted_at, { withYear: false })}</p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* --------------------------- Session detail modal --------------------------- */

function IntakeSessionModal({ sessionId, onClose }) {
  const [detail, setDetail] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setIsLoading(true);
      setError(null);
      try {
        const result = await getIntakeSessionDetail(sessionId);
        if (!cancelled) setDetail(result);
      } catch (err) {
        if (!cancelled) setError(err.message || "Failed to load this intake session.");
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const hpi = detail?.structured_history?.hpi || {};
  const drugAllergy = detail?.structured_history?.drug_allergy || {};
  // Fields the backend marked structurally not-applicable (e.g. site/
  // radiation for a systemic complaint like fatigue or fever) rather than
  // ones the patient actually answered — see orderedAnsweredFields' own
  // comment on excludeKeys.
  const hpiNaFields = new Set(
    Array.isArray(detail?.structured_history?.hpi_na_fields) ? detail.structured_history.hpi_na_fields : []
  );

  // Built from what the SESSION actually captured, with the tables above
  // supplying order and wording — see the "Dynamic field rendering" note.
  const hpiFields = orderedAnsweredFields(hpi, HPI_FIELD_LABELS, hpiNaFields);
  const drugAllergyFields = orderedAnsweredFields(drugAllergy, DRUG_ALLERGY_FIELD_LABELS);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-3xl bg-white border border-slate-200 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 px-6 py-5 border-b border-slate-200 bg-slate-50 sticky top-0">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-blue-600 mb-1">
              Visit Intake Summary
            </p>
            <h3 className="text-xl font-bold text-slate-900 flex items-center gap-2">
              {isLoading ? "Loading…" : detail?.patient_name || "Patient"}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-full border border-slate-200 bg-white p-2.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-6 py-5">
          {isLoading ? (
            <div className="flex items-center gap-2 text-slate-400 text-sm py-8 justify-center">
              <Loader2 size={16} className="animate-spin" />
              Loading intake summary…
            </div>
          ) : error ? (
            <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {error}
            </div>
          ) : (
            <div className="space-y-5">
              {detail.priority === "flagged" && (
                <div className="flex items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
                  <ShieldAlert size={18} className="text-red-600 shrink-0" />
                  <div>
                    <p className="text-sm font-semibold text-red-700">Red flag detected</p>
                    {detail.red_flag_reason && (
                      <p className="text-sm text-red-600">{detail.red_flag_reason}</p>
                    )}
                  </div>
                </div>
              )}

              {detail.chief_complaint && (
                <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                  <p className="text-xs text-slate-500">Reason for visit</p>
                  <p className="text-sm font-medium text-slate-900 mt-0.5">{detail.chief_complaint}</p>
                </div>
              )}

              <div>
                <h4 className="text-sm font-semibold text-slate-700 uppercase tracking-wide mb-2">
                  Symptom Details
                </h4>
                {hpiFields.length === 0 && (
                  <p className="text-sm text-slate-400">
                    Not captured yet — the patient hasn't reached this part of the intake.
                  </p>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {hpiFields.map(({ key, label, value }) => (
                    <div key={key} className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                      <p className="text-xs text-slate-500">{label}</p>
                      <p className="text-sm font-medium text-slate-900 mt-0.5">
                        {formatFieldValue(value)}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <h4 className="text-sm font-semibold text-slate-700 uppercase tracking-wide mb-2 flex items-center gap-1.5">
                  <Pill size={14} />
                  Medications & Allergies
                </h4>
                {drugAllergyFields.length === 0 && (
                  <p className="text-sm text-slate-400">
                    Not captured yet — the patient hasn't reached this part of the intake.
                  </p>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {drugAllergyFields.map(({ key, label, value }) => (
                    <div
                      key={key}
                      className={`rounded-xl border border-slate-100 bg-slate-50 p-3 ${
                        key === "notes" ? "sm:col-span-2" : ""
                      }`}
                    >
                      <p className="text-xs text-slate-500">{label}</p>
                      <p className="text-sm font-medium text-slate-900 mt-0.5">
                        {formatFieldValue(value)}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              <p className="text-xs text-slate-400 pt-1">
                This summary was gathered directly from the patient before their visit — it is not a diagnosis.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function IntakeQueue() {
  const [view, setView] = useState("queue"); // 'queue' | 'history'
  const [sessions, setSessions] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selectedSessionId, setSelectedSessionId] = useState(null);
  const [actioningId, setActioningId] = useState(null);
  const [actionError, setActionError] = useState(null);
  // Red-flag patients that showed up since the doctor opened the page, shown in a banner
  // until dismissed so a new emergency is not missed while the doctor is looking elsewhere.
  const [newFlagged, setNewFlagged] = useState([]);
  const [refreshError, setRefreshError] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);
  // Every session id seen so far (null until the first load) and the ones this doctor has
  // just completed or removed, so a slow refresh cannot bring a finished session back.
  const knownIdsRef = useRef(null);
  const removedIdsRef = useRef(new Set());
  const actioningRef = useRef(false);

  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(null);
  const [historyLoaded, setHistoryLoaded] = useState(false);

  // Takes a fresh copy of the queue from the server and works out which red-flag sessions
  // are new since the last look.
  function applyQueue(result) {
    const visible = result.filter((s) => !removedIdsRef.current.has(s.session_id));
    if (knownIdsRef.current) {
      const fresh = visible.filter((s) => s.priority === "flagged" && !knownIdsRef.current.has(s.session_id));
      if (fresh.length > 0) {
        setNewFlagged((prev) => [
          ...prev,
          ...fresh.filter((f) => !prev.some((p) => p.session_id === f.session_id)),
        ]);
      }
    }
    knownIdsRef.current = new Set(visible.map((s) => s.session_id));
    setSessions(visible);
    setLastUpdated(new Date());
  }

  async function loadQueue() {
    setIsLoading(true);
    setError(null);
    try {
      // The backend already scopes this to doctor_action IS NULL (every session still on
      // this doctor's active queue, in_progress or completed), so nothing is filtered here:
      // IntakeQueueList renders both groups.
      applyQueue(await getIntakeQueue());
    } catch (err) {
      setError(err.message || "Failed to load intake queue.");
      setSessions([]);
    } finally {
      setIsLoading(false);
    }
  }

  // The background refresh: no spinner, and a failed refresh keeps the list on screen and
  // says so, instead of replacing a real queue with an error or an empty list.
  async function refreshQueue() {
    if (actioningRef.current) return;
    try {
      applyQueue(await getIntakeQueue());
      setRefreshError(false);
      // A first load that failed recovers here, with no button press needed.
      setError(null);
    } catch {
      setRefreshError(true);
    }
  }

  useEffect(() => {
    loadQueue();
  }, []);

  // New patients and red flags have to appear without anyone reloading the page.
  usePolling(refreshQueue, { intervalMs: 120000, enabled: view === "queue" && !isLoading });

  // The tab title shows the waiting count (and a flag when there is a red-flag patient), so
  // it is visible from another tab.
  const flaggedCount = sessions.filter((s) => s.priority === "flagged").length;
  useEffect(() => {
    const previous = document.title;
    document.title = `${flaggedCount > 0 ? "🚩 " : ""}(${sessions.length}) Intake Queue`;
    return () => {
      document.title = previous;
    };
  }, [sessions.length, flaggedCount]);

  // History is fetched lazily on first switch to that tab, not on mount —
  // most doctors will spend most of their time on the active queue.
  useEffect(() => {
    if (view !== "history" || historyLoaded) return;
    let cancelled = false;

    (async () => {
      setHistoryLoading(true);
      setHistoryError(null);
      try {
        const result = await getIntakeQueueHistory();
        if (!cancelled) {
          setHistory(result);
          setHistoryLoaded(true);
        }
      } catch (err) {
        if (!cancelled) setHistoryError(err.message || "Failed to load history.");
      } finally {
        if (!cancelled) setHistoryLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [view, historyLoaded]);

  async function handleAction(sessionId, action) {
    if (actioningId) return; // one action in flight at a time
    setActionError(null);
    setActioningId(sessionId);
    actioningRef.current = true;
    try {
      if (action === "completed") {
        await completeIntakeSession(sessionId);
      } else {
        await removeIntakeSession(sessionId);
      }
      // Drop it from the live queue immediately — the row already moved
      // server-side (doctor_action is set), no need to re-fetch the whole
      // list. Invalidate the cached history so the next visit to that tab
      // picks up this action rather than showing stale data.
      removedIdsRef.current.add(sessionId);
      setSessions((prev) => prev.filter((s) => s.session_id !== sessionId));
      setNewFlagged((prev) => prev.filter((f) => f.session_id !== sessionId));
      setHistoryLoaded(false);
    } catch (err) {
      setActionError(err.message || `Failed to mark this session as ${action}.`);
    } finally {
      actioningRef.current = false;
      setActioningId(null);
    }
  }

  return (
    <div className="h-screen overflow-hidden bg-slate-50 flex">
      <DoctorSidebar />

      <div className="flex-1 flex flex-col h-screen overflow-hidden min-w-0">
        <AppHeader shadow />

        <main className="flex-1 overflow-y-auto px-6 md:px-10 py-8">
          <PageHeader
            count={view === "queue" ? sessions.length : history.length}
            isLoading={view === "queue" ? isLoading : historyLoading}
            view={view}
          />
          <ViewTabs view={view} onChangeView={setView} />

          {view === "queue" && newFlagged.length > 0 && (
            <div role="alert" className="mb-4 rounded-xl border border-red-300 bg-red-50 px-4 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-2 min-w-0">
                  <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-red-800">
                      {newFlagged.length === 1 ? "New red-flag patient" : `${newFlagged.length} new red-flag patients`}
                    </p>
                    <ul className="mt-1 space-y-1">
                      {newFlagged.map((f) => (
                        <li key={f.session_id} className="text-sm text-red-700">
                          <button
                            type="button"
                            onClick={() => setSelectedSessionId(f.session_id)}
                            className="font-medium underline underline-offset-2"
                          >
                            {f.patient_name}
                          </button>
                          {f.red_flag_reason ? `: ${f.red_flag_reason}` : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setNewFlagged([])}
                  className="shrink-0 text-xs font-semibold text-red-700 hover:text-red-900"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {actionError && (
            <div className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {actionError}
            </div>
          )}

          {view === "queue" && !isLoading && !error && (
            <p className={`mb-3 text-xs ${refreshError ? "text-amber-700" : "text-slate-400"}`}>
              {refreshError
                ? "Couldn't refresh just now. Showing the last list and trying again."
                : lastUpdated
                  ? `Updates automatically. Last checked ${lastUpdated.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`
                  : ""}
            </p>
          )}

          {view === "queue" ? (
            <IntakeQueueList
              sessions={sessions}
              isLoading={isLoading}
              error={error}
              onRetry={loadQueue}
              onSelect={setSelectedSessionId}
              onComplete={(id) => handleAction(id, "completed")}
              onRemove={(id) => handleAction(id, "removed")}
              actioningId={actioningId}
            />
          ) : (
            <IntakeHistoryList
              history={history}
              isLoading={historyLoading}
              error={historyError}
              onSelect={setSelectedSessionId}
            />
          )}
        </main>
      </div>

      {selectedSessionId && (
        <IntakeSessionModal
          sessionId={selectedSessionId}
          onClose={() => setSelectedSessionId(null)}
        />
      )}
    </div>
  );
}
