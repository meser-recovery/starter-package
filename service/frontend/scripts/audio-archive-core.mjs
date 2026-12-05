import { isUuid, sha256Hex, validateSessionManifest } from './audio-archive-client.mjs';

export const workflows = Object.freeze({ announcement: 'Анонс-мейкер', speaker: 'Спикерская' });
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
export const statuses = Object.freeze({ new: 'Новая', in_progress: 'В работе', result_ready: 'Результат готов' });
export const lifecycleLabel = session => session.lifecycle.state === 'incoming' ? 'В рабочем списке' : 'Убрана из рабочего списка';
export const sourceLabel = session => session.sourceState === 'available' ? 'Исходники доступны' :
  session.sourceState === 'deleted' ? 'Исходники удалены' : 'Исходники недоступны';
export const eligible = session => session.lifecycle.state === 'incoming' && session.sourceState === 'available';
export function processingAvailabilityMessage(session) {
  if (session.sourceState === 'deleted') return session.lifecycle.state !== 'incoming' ?
    'Запись убрана из рабочего списка, а исходные дорожки удалены. Возврат в рабочий список не восстановит исходники и обработку. Сохранённые готовые версии остаются доступны.' :
    'Исходные дорожки удалены. Новая обработка недоступна. Сохранённые готовые версии остаются доступны.';
  if (session.lifecycle.state !== 'incoming') return 'Запись убрана из рабочего списка. Верните её в рабочий список, чтобы продолжить обработку.';
  return 'Исходники недоступны. Новая обработка сейчас недоступна. Сохранённые готовые версии остаются доступны.';
}
export function pageItems(items, page = 0, pageSize = 10) {
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('Некорректная страница.');
  return items.slice(page * pageSize, (page + 1) * pageSize);
}
export function latestOutput(session, workflow) {
  if (!hasOwn(workflows, workflow)) throw new Error('Неизвестный вид работы.');
  return [...session.workflows[workflow].outputs].sort((a, b) => b.version - a.version || String(a.outputId).localeCompare(String(b.outputId)))[0] || null;
}
export function speakerRecoveryBinding(operation, context = {}) {
  const belongs = Boolean(context.archiveMode && context.workflow === 'speaker' && context.sessionId &&
    operation?.kind === 'publication' && operation.workflow === 'speaker' && operation.sessionId === context.sessionId);
  const candidate = context.candidate;
  const exactCandidate = Boolean(belongs && candidate?.sessionId === operation.sessionId &&
    (!operation.candidateFingerprint || candidate.candidateFingerprint === operation.candidateFingerprint));
  return { belongs, exactCandidate };
}
export async function speakerAttemptTransactionId(attempt) {
  if (attempt.transactionId) return attempt.transactionId;
  if (!attempt.plan || !attempt.key) return null;
  const hex = (await sha256Hex(`publication:speaker:${attempt.session.id}:${attempt.key}`)).slice(0, 32).split('');
  hex[12] = '5'; hex[16] = ['8', '9', 'a', 'b'][Number.parseInt(hex[16], 16) & 3];
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

function speakerJobMatchesAttempt(job, attempt) {
  const { session, draft, projectState, candidate } = attempt;
  const linked = job?.projectState;
  return Boolean(job?.sessionId === session.id && job.workflow === 'speaker' &&
    job.candidateFingerprint === candidate.candidateFingerprint && job.sizeBytes === candidate.sizeBytes && job.sha256 === candidate.sha256 &&
    job.sourceSessionRevision === candidate.sourceSessionRevision && linked && linked.sessionId === projectState.sessionId &&
    linked.draftRevision === draft.draftRevision && linked.stateFingerprint === projectState.stateFingerprint);
}

// Only these structured reservation responses are emitted before the server commits
// a reservation. A prior uncertain submission of this key remains uncertain.
const definiteReservationRejections = new Set([
  'canonical_changed', 'repository_conflict', 'speaker_save_active', 'draft_changed',
  'provenance_stale', 'source_mismatch', 'draft_mismatch', 'project_state_mismatch',
  'project_state_required', 'output_identity_in_use', 'session_archived', 'sources_unavailable'
]);
export function isDefiniteSpeakerReservationRejection(error) {
  return error?.status === 409 && definiteReservationRejections.has(error.code);
}

async function rejectedAttemptHasNoConsequences(gateway, attempt, id) {
  if (!definiteReservationRejections.has(attempt.definiteReservationRejection) || attempt.uncertainReservation || attempt.transactionId) return false;
  try {
    const before = await gateway.listAttention({ refresh: true });
    try { await gateway.speakerSaveJob(id); return false; }
    catch (error) { if (error?.status !== 404) return false; }
    const after = await gateway.listAttention({ refresh: true });
    const active = result => result.transactions.some(item => item.kind === 'publication' && item.workflow === 'speaker' && item.sessionId === attempt.session.id);
    return Boolean(before.snapshot && before.snapshot === after.snapshot && !active(before) && !active(after));
  } catch { return false; }
}

// A missing or unreadable job is ambiguous: a reservation may still be in flight.
export async function terminalSpeakerAttempt(gateway, attempt) {
  const id = await speakerAttemptTransactionId(attempt);
  if (!id) return { terminal: false, unstarted: true };
  let job;
  try { job = await gateway.speakerSaveJob(id); }
  catch (error) {
    if (error?.status === 404 && await rejectedAttemptHasNoConsequences(gateway, attempt, id)) return { terminal: true, rejected: true };
    return { terminal: false, unknown: true };
  }
  if (job.transactionId !== id || !speakerJobMatchesAttempt(job, attempt)) return { terminal: false, unknown: true };
  return { terminal: ['finalized', 'discarded'].includes(job.state), job };
}

// Reconcile with canonical attention and job records before starting a save.
export async function reconcileSpeakerAttempt(gateway, attempt) {
  const { session, draft, candidate } = attempt;
  let own = null;
  const id = await speakerAttemptTransactionId(attempt);
  if (id) {
    try { own = await gateway.speakerSaveJob(id); } catch (error) { if (error.status !== 404) throw error; }
  }
  const attention = await gateway.listAttention({ refresh: true });
  const active = attention.transactions.filter(item => item.kind === 'publication' && item.workflow === 'speaker' && item.sessionId === session.id);
  if (active.length > 1) throw Object.assign(new Error('Обнаружено несколько незавершённых сохранений. Проверьте операции в архиве.'), { code: 'speaker_save_active' });
  const current = await gateway.getSession(session.id);
  if (own || active.length) {
    if (own && active.length && own.transactionId !== active[0].transactionId) throw Object.assign(new Error('Обнаружено другое незавершённое сохранение. Проверьте операции в архиве.'), { code: 'speaker_save_different' });
    const job = own || await gateway.speakerSaveJob(active[0].transactionId);
    if (!speakerJobMatchesAttempt(job, attempt) || !['uploading', 'cancelled', 'finalizing', 'finalized'].includes(job.state)) {
      throw Object.assign(new Error('Незавершённое сохранение относится к другому результату или его идентичность не подтверждена. Проверьте операции в архиве.'), { code: 'speaker_save_different' });
    }
    if (job.state !== 'finalized' && (current.revision !== job.reservedSessionRevision || current.workflows.speaker.currentDraft?.revision !== draft.draftRevision)) {
      throw Object.assign(new Error('Запись или проект изменились после резервирования. Проверьте состояние проекта и незавершённое сохранение.'), { code: 'project_changed' });
    }
    return { job };
  }
  if (current.revision !== session.revision || current.workflows.speaker.currentDraft?.revision !== draft.draftRevision) {
    throw Object.assign(new Error('Запись или проект изменились. Проверьте актуальное состояние и незавершённые сохранения.'), { code: 'project_changed' });
  }
  if (attempt.rejected && !['canonical_changed', 'repository_conflict'].includes(attempt.rejected)) throw Object.assign(new Error('Сервер отклонил сохранение. Проверьте причину отказа и состояние архива перед новым действием.'), { code: 'save_rejected' });
  return { job: null };
}

export function createSpeakerRecoveryAttempt(session, work, keyFactory = () => crypto.randomUUID()) {
  return { session: structuredClone(session), work, files: null, target: null, controller: null,
    ingestionKey: keyFactory(), continuationKey: keyFactory(), continuationRequest: null };
}
export function recoveryContinuationRequest(recovery, source, target) {
  if (!recovery.continuationRequest) {
    recovery.continuationRequest = { schemaVersion: 1,
      expectedSourceSessionRevision: source.revision, expectedTargetSessionRevision: target.revision,
      sourceDraftRevision: recovery.work.continuation.sourceDraftRevision,
      sourceOutputId: recovery.work.continuation.sourceOutputId, targetSessionId: target.id,
      idempotencyKey: recovery.continuationKey };
  }
  return structuredClone(recovery.continuationRequest);
}
const normalized = value => String(value || '').normalize('NFKC').toLocaleLowerCase('ru');
const compareText = (a, b) => String(a).localeCompare(String(b), 'ru');
const timestamp = value => value ? Date.parse(value) : NaN;
export function dateLabel(value) {
  return Number.isFinite(timestamp(value)) ? new Intl.DateTimeFormat('ru-RU', {
    dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC'
  }).format(new Date(value)) + ' UTC' : 'Дата не указана';
}
export const bytesLabel = value => {
  const unit = value < 1024 ? [1, 'байт'] : value < 1048576 ? [1024, 'КБ'] : [1048576, 'МБ'];
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value / unit[0]) + ' ' + unit[1];
};
export function mergeSessions(...lists) {
  const merged = new Map();
  for (const session of lists.flat()) {
    if (!validateSessionManifest(session)) throw new Error('Данные записи повреждены.');
    if (!merged.has(session.id) || merged.get(session.id).revision < session.revision) merged.set(session.id, session);
  }
  return [...merged.values()];
}
export function validateDateRange(from = '', to = '') {
  for (const value of [from, to]) if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) throw new Error('Укажите корректные даты.');
  if (from && to && from > to) throw new Error('Дата «от» должна быть не позже даты «до».');
}
function compareDate(a, b, direction) {
  const x = timestamp(a), y = timestamp(b);
  if (!Number.isFinite(x)) return Number.isFinite(y) ? 1 : 0;
  if (!Number.isFinite(y)) return -1;
  return (x - y) * direction;
}
export function selectSessions(sessions, filters = {}, transactions = null) {
  validateDateRange(filters.from, filters.to);
  const query = normalized(filters.search).trim();
  const attention = new Set(transactions?.map(item => item.sessionId));
  return sessions.filter(session => {
    if (query && normalized(session.id) !== query && ![session.title, ...session.sourceTracks.map(t => t.originalName)].some(v => normalized(v).includes(query))) return false;
    if (filters.lifecycle && session.lifecycle.state !== filters.lifecycle) return false;
    if (filters.sources && (session.sourceState === 'available' ? 'available' : 'unavailable') !== filters.sources) return false;
    if (filters.attention && !attention.has(session.id)) return false;
    if (filters.speakerProject && !session.workflows.speaker.currentDraft) return false;
    if (filters.announcementResult && !session.workflows.announcement.outputs.length) return false;
    if (filters.speakerResult && !session.workflows.speaker.outputs.length) return false;
    for (const workflow of Object.keys(workflows)) {
      const state = filters[workflow + 'State'], result = filters[workflow + 'Result'];
      if (state && session.workflows[workflow].status !== state) return false;
      if (result && Boolean(session.workflows[workflow].outputs.length) !== (result === 'yes')) return false;
    }
    const day = Number.isFinite(timestamp(session.recordedAt)) ? new Date(session.recordedAt).toISOString().slice(0, 10) : '';
    return !((filters.from || filters.to) && (!day || (filters.from && day < filters.from) || (filters.to && day > filters.to)));
  }).sort((a, b) => {
    const sort = filters.sort || 'newest';
    const order = sort === 'title' ? compareText(a.title, b.title) : sort === 'title-desc' ? compareText(b.title, a.title) :
      sort === 'updated' ? compareDate(a.updatedAt, b.updatedAt, -1) : compareDate(a.recordedAt, b.recordedAt, sort === 'oldest' ? 1 : -1);
    return order || compareText(a.id, b.id);
  });
}
export function selectResults(sessions, workflow, sort = 'newest') {
  if (!hasOwn(workflows, workflow)) throw new Error('Неизвестный вид работы.');
  return sessions.flatMap(session => session.workflows[workflow].outputs.map(output => ({ session, output, workflow })))
    .sort((a, b) => (sort === 'version' ? a.output.version - b.output.version : sort === 'version-desc' ? b.output.version - a.output.version :
      sort === 'title' ? compareText(a.session.title, b.session.title) : compareDate(a.output.createdAt, b.output.createdAt, sort === 'oldest' ? 1 : -1)) ||
      compareText(a.session.id, b.session.id) || a.output.version - b.output.version || compareText(a.output.outputId, b.output.outputId));
}
export function overview(sessions, maintenance) {
  return {
    incoming: sessions ? sessions.filter(s => s.lifecycle.state === 'incoming').length : null,
    archived: sessions ? sessions.filter(s => s.lifecycle.state === 'archived').length : null,
    announcement: sessions ? selectResults(sessions, 'announcement').length : null,
    speaker: sessions ? selectResults(sessions, 'speaker').length : null,
    attention: maintenance ? maintenance.transactions.length : null,
    orphans: maintenance ? maintenance.orphans.length : null
  };
}
export function recoveryPolicy(operation) {
  const readOnly = { actions: [], local: 'Состояние не распознано. Доступен только просмотр.' };
  if (!operation || !isUuid(operation.transactionId)) return readOnly;
  if (operation.kind === 'pending_delete') return operation.state === 'pending_delete' ? {
    actions: [['retry', 'Продолжить удаление']], local: 'Удаление уже начато. Отмена и восстановление удалённых байтов недоступны.'
  } : readOnly;
  if (!['ingestion', 'publication'].includes(operation.kind)) return readOnly;
  if (operation.kind === 'publication' && !hasOwn(workflows, operation.workflow)) return readOnly;
  const states = operation.kind === 'ingestion' ? ['uploading', 'staged', 'discarding'] : ['uploading', 'cancelled', 'finalizing', 'discarding'];
  if (!states.includes(operation.state)) return readOnly;
  if (operation.state === 'discarding') return { actions: [['discard', 'Завершить удаление незавершённого сохранения']], local: 'Возобновление сохранения недоступно: удаление уже начато.' };
  if (!Number.isSafeInteger(operation.totalParts) || operation.totalParts < 1 || !Number.isSafeInteger(operation.uploadedParts) ||
      operation.uploadedParts < 0 || operation.uploadedParts > operation.totalParts || typeof operation.canFinalize !== 'boolean' ||
      operation.canFinalize !== (operation.totalParts === operation.uploadedParts)) return readOnly;
  if (operation.canFinalize) return { actions: [['resume', 'Завершить сохранение']], local: 'Все части переданы. Локальные файлы не нужны.' };
  if (operation.state === 'finalizing') return readOnly;
  return { actions: [['discard', 'Удалить незавершённое сохранение']], local: operation.kind === 'ingestion' ?
    'Нужны исходные файлы и прежний контекст загрузки. Вернитесь в уже открытую вкладку редактора. Если контекст потерян, удалите незавершённую операцию и создайте новую запись в редакторе.' :
    'Нужен точно тот же локальный результат и прежний контекст сохранения. Вернитесь в уже открытую вкладку редактора и продолжите сохранение там. Повторная сборка не заменяет потерянный результат; если он утрачен, продолжение недоступно.' };
}
export function parseEditorIntent(search) {
  const params = new URLSearchParams(search);
  if (!params.has('session') && !params.has('workflow')) return null;
  const allowed = new Set(['session', 'workflow', 'projectRevision', 'speakerOutput']);
  if (params.getAll('session').length !== 1 || params.getAll('workflow').length !== 1 ||
      [...params.keys()].some(key => !allowed.has(key)) ||
      !isUuid(params.get('session')) || !hasOwn(workflows, params.get('workflow'))) throw new Error('Некорректная ссылка на обработку. Откройте запись из аудиоархива.');
  const revisions = params.getAll('projectRevision'), outputs = params.getAll('speakerOutput');
  if (revisions.length > 1 || outputs.length > 1 || (revisions.length && outputs.length) ||
      ((revisions.length || outputs.length) && params.get('workflow') !== 'speaker')) {
    throw new Error('Ссылка содержит конфликтующие намерения продолжения проекта.');
  }
  let projectRevision = null, speakerOutput = null;
  if (revisions.length) {
    if (!/^[1-9][0-9]*$/.test(revisions[0]) || !Number.isSafeInteger(Number(revisions[0]))) throw new Error('Некорректная версия состояния проекта.');
    projectRevision = Number(revisions[0]);
  }
  if (outputs.length) {
    if (!isUuid(outputs[0])) throw new Error('Некорректная финальная версия проекта.');
    speakerOutput = outputs[0];
  }
  return { sessionId: params.get('session'), workflow: params.get('workflow'),
    ...(projectRevision ? { projectRevision } : {}), ...(speakerOutput ? { speakerOutput } : {}) };
}
export function parseArchiveIntent(search) {
  const params = new URLSearchParams(search);
  if (!params.has('session')) return null;
  if (params.getAll('session').length !== 1 || [...params.keys()].some(key => key !== 'session') || !isUuid(params.get('session'))) {
    throw new Error('Некорректная ссылка на запись. Откройте запись из списка аудиоархива.');
  }
  return { sessionId: params.get('session') };
}
export function editorUrl(session, workflow) {
  if (!eligible(session) || !hasOwn(workflows, workflow)) throw new Error('Для обработки нужны запись в рабочем списке и доступные исходники.');
  return `Audio-Editor.html?session=${encodeURIComponent(session.id)}&workflow=${workflow}`;
}
export function deletionImpact(preview, target) {
  const counts = { announcement: preview.announcementVersions, speaker: preview.speakerVersions };
  const states = Number.isSafeInteger(preview.speakerProjectStates) ? preview.speakerProjectStates : 0;
  const all = `Исходники: ${preview.sourceTracks}; версии «Анонс-мейкер»: ${counts.announcement}; версии «Спикерская»: ${counts.speaker}; сохранённые настройки обработки: ${preview.drafts}; состояния проекта «Спикерская»: ${states}.`;
  if (target.kind === 'purge') return { removed: `Запись целиком. ${all}`, retained: 'Только служебная отметка об удалении; запись и её данные восстановить нельзя.' };
  if (target.kind === 'sources') return { removed: `Исходные дорожки будут удалены: ${preview.sourceTracks}. Каноническое редактирование станет недоступным.`, retained: `История проекта (${states}) и готовые версии останутся доступны. Метаданные записи, сохранённые настройки обработки (${preview.drafts}), все сохранённые результаты: «Анонс-мейкер» ${counts.announcement}, «Спикерская» ${counts.speaker}.` };
  const label = workflows[target.workflow];
  if (!label || !['output-version', 'output-series'].includes(target.kind)) throw new Error('Неизвестная цель удаления.');
  const removed = target.kind === 'output-version' ? 1 : counts[target.workflow];
  return { removed: target.kind === 'output-version' ? `«${label}», версия ${target.version}.` : `Все результаты «${label}»: ${removed}.`,
    retained: `Исходники (${preview.sourceTracks}), сохранённые настройки обработки (${preview.drafts}), состояния проекта «Спикерская» (${states}), метаданные и результаты другого вида работы (${counts[target.workflow === 'speaker' ? 'announcement' : 'speaker']}); остальные версии «${label}»: ${counts[target.workflow] - removed}. Удаление результата не удаляет состояние проекта; номера версий не переиспользуются.` };
}
// Independent generations fence authentication, listing, detail and playback completions.
export class RequestGeneration {
  constructor() { this.value = 0; }
  next() { return ++this.value; }
  current(value) { return value === this.value; }
}
