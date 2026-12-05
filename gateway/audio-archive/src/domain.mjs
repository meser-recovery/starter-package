import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { importPath, validateImport } from "./settings.mjs";
import { ArchiveReadModel, listQuery } from './read-model.mjs';
import { isDeepStrictEqual } from "node:util";
import {
  SCHEMA_VERSION, MAX_PART_BYTES, WORKFLOWS, ValidationError, assertExactKeys, assertInteger, assertSha256,
  assertTimestamp, assertUuid, assetName, catalogEntry, hashIdempotencyKey, normalizeFilename, normalizeMediaType,
  uuidFromIdempotencyKey, canonicalReleaseAssetUrl, recipePath, projectStatePath, computeProjectStateFingerprint,
  validateProjectState, validateAnnouncementDraftPayload, validateSpeakerDraftPayload, validateAnnouncementRecipe,
  validateSpeakerRecipe, validateSpeakerPublicationPlan, validateCatalog, validateDraft, validateIngestionPlan, validatePublicationPlan,
  validateSourceSession, validateTombstone, validateTransaction
} from "./validation.mjs";

// Only the existing maintenance entry point can grant historical finalization.
const ACCEPTED_ZOOM_RECOVERY = Symbol("accepted Zoom parts recovery");

function conflict(message = "Canonical state changed; reload and retry") {
  const error = new Error(message);
  error.status = 409;
  const codes = {
    "Canonical state changed; reload and retry": "canonical_changed",
    "Idempotency publication request mismatch": "idempotency_mismatch",
    "Finish or discard the existing speaker save before starting another": "speaker_save_active",
    "Announcement draft changed; reload before publication": "draft_changed",
    "Processor provenance is stale": "provenance_stale",
    "Processor source provenance does not match Source Session": "source_mismatch",
    "speaker draft does not match the processed candidate": "draft_mismatch",
    "Speaker final does not match the current immutable project state": "project_state_mismatch",
    "Save the Speaker project before creating a new final version": "project_state_required",
    "Publication output identity is already in use": "output_identity_in_use",
    "Archived Source Session must be restored before publication": "session_archived",
    "Source Session audio is unavailable for publication": "sources_unavailable",
    "Source Session changed after version reservation": "reserved_session_changed",
    "speaker assets failed final integrity verification": "integrity_failed",
    "speaker asset bytes failed final integrity verification": "integrity_failed",
    "speaker logical result failed final integrity verification": "integrity_failed",
    "All planned parts must upload before finalization": "parts_incomplete",
    "Publication job is being discarded or was discarded": "save_discarded"
  };
  error.code = codes[message] || "conflict";
  return error;
}

function notFound(message = "Source Session not found") {
  const error = new Error(message);
  error.status = 404;
  return error;
}

function nowIso(clock) {
  return new Date(clock()).toISOString();
}

function publicationFailure(phase, clock, workflow = "announcement") {
  const label = workflow === "speaker" ? "Speaker save" : "Announcement";
  const failures = {
    upload: { code: "upload_failed", message: `${label} part upload failed; retry is safe.` },
    finalize: { code: "finalize_failed", message: `${label} finalization failed; retry or discard is required.` }
  };
  return { ...failures[phase], at: nowIso(clock) };
}

function safeTitle(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 200) throw new ValidationError("Title must contain 1 to 200 characters");
  return value.trim();
}

function emptyCatalog() {
  return { schemaVersion: SCHEMA_VERSION, revision: 0, updatedAt: null, entries: [] };
}

function workflowState(name) {
  return { workflow: name, status: "new", currentDraft: null, outputs: [], deletedVersions: [], nextVersion: 1 };
}

function transactionPath(kind, transactionId) {
  return `transactions/${kind}-${assertUuid(transactionId, "transactionId")}.json`;
}

function sessionPath(sessionId) {
  return `sessions/${assertUuid(sessionId, "sessionId")}.json`;
}

function draftPath(sessionId, workflow) {
  assertUuid(sessionId, "sessionId");
  if (!WORKFLOWS.includes(workflow)) throw new ValidationError("Unknown workflow");
  return `drafts/${sessionId}/${workflow}.json`;
}

function publicationPath(transactionId) {
  return transactionPath("publish", transactionId);
}

function publicSession(session) {
  validateSourceSession(session);
  return structuredClone(session);
}

function digestBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sameDigest(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sameAction(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameIngestionRequest(transaction, request) {
  return transaction.title === request.title && transaction.recordedAt === request.recordedAt &&
    transaction.origin === request.origin && transaction.supersedesSessionId === request.supersedesSessionId &&
    isDeepStrictEqual(transaction.plan, request.plan);
}

function requestFingerprint(value) {
  const canonical = (input) => Array.isArray(input) ? input.map(canonical) : input && typeof input === "object" ?
    Object.fromEntries(Object.keys(input).sort().map((key) => [key, canonical(input[key])])) : input;
  return createHash("sha256").update(JSON.stringify(canonical(value)), "utf8").digest("hex");
}

export class AudioArchiveDomain {
  constructor(repository, { acceptedPartBytes, clock = () => Date.now() }) {
    this.repository = repository;
    this.acceptedPartBytes = acceptedPartBytes;
    this.clock = clock;
    this.readModel = new ArchiveReadModel(repository);
    this.listQueries = new Map();
    this.attentionReads = new Map();
    this.attentionSnapshot = null;
  }

  async snapshot() {
    const head = await this.repository.getHead();
    const stored = await this.repository.readJson("catalog.json", head);
    return { head, catalog: stored ? validateCatalog(stored.data) : emptyCatalog() };
  }

  async sessionSnapshot(sessionId) {
    const head = await this.repository.getHead();
    const stored = await this.repository.readJson(sessionPath(sessionId), head);
    if (!stored) throw notFound();
    if (stored.data?.kind === "deletion_tombstone") throw notFound("Source Session was permanently deleted");
    return { head, session: validateSourceSession(stored.data) };
  }

  async listSessions(lifecycle) {
    if (!["incoming", "archived"].includes(lifecycle)) throw new ValidationError("Invalid lifecycle filter");
    const { head, catalog } = await this.snapshot();
    const sessions = [];
    for (const entry of catalog.entries) {
      const stored = await this.repository.readJson(sessionPath(entry.id), head);
      if (!stored || stored.data?.kind === "deletion_tombstone") continue;
      const session = validateSourceSession(stored.data);
      if (session.lifecycle.state === lifecycle) sessions.push(publicSession(session));
    }
    sessions.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || left.title.localeCompare(right.title, "ru"));
    return { revision: catalog.revision, sessions };
  }

  async querySessions(input) {
    const query = listQuery(input), key = JSON.stringify(query);
    if (this.listQueries.has(key)) return structuredClone(await this.listQueries.get(key));
    const pending = this.readModel.query(query, head => this.listAttention(head));
    this.listQueries.set(key, pending);
    try { return structuredClone(await pending); } finally { this.listQueries.delete(key); }
  }

  async getSession(sessionId) {
    return publicSession((await this.sessionSnapshot(sessionId)).session);
  }

  async downloadSourcePart(sessionId, blobId, partNumber, signal) {
    const abort = () => { if (signal?.aborted) throw Object.assign(new Error('Source part transfer cancelled'), { name: 'AbortError', status: 499 }); };
    abort();
    const id = assertUuid(blobId, "blobId");
    assertInteger(partNumber, 1, 9999, "partNumber");
    const session = (await this.sessionSnapshot(sessionId)).session;
    abort();
    if (session.sourceState !== "available") throw notFound("Source Session audio is unavailable");
    const track = session.sourceTracks.find((item) => item.blobId === id);
    const part = track?.parts.find((item) => item.partNumber === partNumber);
    if (!part) throw notFound("Source Session part not found");
    let bytes;
    try { bytes = await this.repository.downloadReleaseAsset(part.assetId, signal); }
    catch (error) { abort(); throw error; }
    abort();
    if (bytes.byteLength !== part.sizeBytes || !sameDigest(digestBytes(bytes), part.sha256)) {
      throw conflict("Release asset failed integrity verification");
    }
    return { bytes, assetName: part.assetName };
  }

  async waveformSource(sessionId, blobId) {
    const id = assertUuid(blobId, "blobId");
    const session = (await this.sessionSnapshot(sessionId)).session;
    if (session.sourceState !== "available") throw notFound("Source Session audio is unavailable");
    const track = session.sourceTracks.find((item) => item.blobId === id);
    if (!track) throw notFound("Source Session track not found");
    return Object.freeze({
      sessionId: session.id,
      blobId: track.blobId,
      sizeBytes: track.sizeBytes,
      sha256: track.sha256,
      mediaType: track.mediaType,
      parts: Object.freeze(track.parts.map(part => Object.freeze({
        partNumber: part.partNumber, assetId: part.assetId, sizeBytes: part.sizeBytes, sha256: part.sha256
      })))
    });
  }

  async getOutput(sessionId, outputId, workflow = "announcement") {
    if (!WORKFLOWS.includes(workflow)) throw new ValidationError("Unknown output workflow");
    const id = assertUuid(outputId, "outputId");
    const { head, session } = await this.sessionSnapshot(sessionId);
    const output = session.workflows[workflow].outputs.find((item) => item.outputId === id);
    if (!output) throw notFound(`${workflow} output not found`);
    const stored = await this.repository.readJson(recipePath(session.id, id, workflow), head);
    if (!stored) throw conflict(`${workflow} recipe is missing`);
    const recipe = workflow === "speaker" ? validateSpeakerRecipe(stored.data) : validateAnnouncementRecipe(stored.data);
    if (recipe.sessionId !== session.id || recipe.outputId !== output.outputId || recipe.version !== output.version ||
        recipe.processorVersion !== output.processorVersion || recipe.result.sizeBytes !== output.sizeBytes || recipe.result.sha256 !== output.sha256) {
      throw conflict(`${workflow} recipe does not match its output`);
    }
    return { output: structuredClone(output), recipe };
  }

  getAnnouncementOutput(sessionId, outputId) { return this.getOutput(sessionId, outputId, "announcement"); }
  getSpeakerOutput(sessionId, outputId) { return this.getOutput(sessionId, outputId, "speaker"); }

  async downloadOutputPart(sessionId, outputId, blobId, partNumber, workflow = "announcement") {
    const metadata = await this.getOutput(sessionId, outputId, workflow);
    const id = assertUuid(blobId, "blobId");
    assertInteger(partNumber, 1, 9999, "partNumber");
    if (metadata.output.blobId !== id) throw notFound(`${workflow} output blob not found`);
    const part = metadata.output.parts.find((item) => item.partNumber === partNumber);
    if (!part) throw notFound("Announcement output part not found");
    const bytes = await this.repository.downloadReleaseAsset(part.assetId);
    if (bytes.byteLength !== part.sizeBytes || !sameDigest(digestBytes(bytes), part.sha256)) {
      throw conflict(`${workflow} asset failed integrity verification`);
    }
    return { bytes, assetName: part.assetName };
  }

  downloadAnnouncementPart(sessionId, outputId, blobId, partNumber) {
    return this.downloadOutputPart(sessionId, outputId, blobId, partNumber, "announcement");
  }
  downloadSpeakerPart(sessionId, outputId, blobId, partNumber) {
    return this.downloadOutputPart(sessionId, outputId, blobId, partNumber, "speaker");
  }

  async publicationSnapshot(transactionId) {
    const head = await this.repository.getHead();
    const path = publicationPath(transactionId);
    const stored = await this.repository.readJson(path, head);
    if (!stored || stored.data?.kind !== "publication") throw notFound("Publication job not found");
    return { head, path, transaction: validateTransaction(stored.data) };
  }

  publicPublicationJob(transaction) {
    const requiredParts = transaction.plan.parts.length;
    const complete = transaction.uploadedParts.length === requiredParts;
    const mayFinalize = !["discarding", "discarded"].includes(transaction.state);
    return {
      transactionId: transaction.transactionId,
      sessionId: transaction.sessionId,
      workflow: transaction.workflow,
      outputId: transaction.outputId,
      blobId: transaction.blobId,
      state: transaction.state,
      reservedVersion: transaction.reservedVersion,
      reservedSessionRevision: transaction.reservedSessionRevision,
      uploadedParts: transaction.uploadedParts.length,
      totalParts: requiredParts,
      canFinalize: mayFinalize && complete,
      requiresLocalResult: mayFinalize && !complete,
      candidateFingerprint: transaction.workflow === "speaker" ? transaction.plan.recipe.candidateFingerprint : null,
      projectState: transaction.workflow === "speaker" ? structuredClone(transaction.plan.recipe.projectState || null) : null,
      sourceSessionRevision: transaction.workflow === "speaker" ? transaction.plan.recipe.sourceSessionRevision : null,
      sizeBytes: transaction.plan.sizeBytes,
      sha256: transaction.plan.sha256,
      parts: transaction.workflow === "speaker" ? transaction.plan.parts.map((part) => ({ ...part })) : null,
      uploadedPartNumbers: transaction.uploadedParts.map((part) => part.partNumber).sort((a, b) => a - b),
      failure: structuredClone(transaction.failure),
      updatedAt: transaction.updatedAt
    };
  }

  async persistPublicationFailure(transactionId, phase, observedRevision) {
    try {
      const { head, path, transaction } = await this.publicationSnapshot(transactionId);
      if (transaction.revision !== observedRevision || ["finalized", "discarded"].includes(transaction.state)) return;
      const failed = validateTransaction({ ...transaction, revision: transaction.revision + 1,
        failure: publicationFailure(phase, this.clock, transaction.workflow), updatedAt: nowIso(this.clock) });
      await this.repository.commitJson(head, { [path]: failed }, `Record ${transaction.workflow} ${phase} failure ${transactionId}`);
    } catch { /* Failure reporting is best effort and must not replace the attributable error. */ }
  }

  async activePublications(sessionId, head = null, excluding = null, workflow = null) {
    const ref = head || await this.repository.getHead();
    const jobs = [];
    for (const item of await this.repository.listJson("transactions/", ref)) {
      if (item.invalid || item.data?.kind !== "publication") continue;
      try {
        const job = validateTransaction(item.data);
        if (job.sessionId === sessionId && job.transactionId !== excluding && (!workflow || job.workflow === workflow) &&
            ["uploading", "cancelled", "finalizing", "discarding"].includes(job.state)) jobs.push(job);
      } catch { /* Invalid jobs fail closed elsewhere and are not resumable. */ }
    }
    return jobs;
  }

  async beginPublication(sessionId, body, workflow = "announcement") {
    if (!WORKFLOWS.includes(workflow)) throw new ValidationError("Unknown output workflow");
    assertExactKeys(body, ["schemaVersion", "expectedRevision", "expectedDraftRevision", "idempotencyKey", "plan"], "begin publication");
    if (body.schemaVersion !== SCHEMA_VERSION) throw new ValidationError("Unsupported publication schema");
    assertInteger(body.expectedRevision, 1, Number.MAX_SAFE_INTEGER, "expectedRevision");
    assertInteger(body.expectedDraftRevision, workflow === "speaker" ? 1 : 0, Number.MAX_SAFE_INTEGER, "expectedDraftRevision");
    const idempotencyHash = hashIdempotencyKey(body.idempotencyKey);
    const transactionIdentity = workflow === "announcement" ? `publication:${sessionId}:${body.idempotencyKey}` :
      `publication:speaker:${sessionId}:${body.idempotencyKey}`;
    const transactionId = uuidFromIdempotencyKey(transactionIdentity);
    const path = publicationPath(transactionId);
    const plan = workflow === "speaker" ? validateSpeakerPublicationPlan(body.plan, this.acceptedPartBytes) : validatePublicationPlan(body.plan, this.acceptedPartBytes);
    const immutableRequest = { sessionId, workflow, expectedRevision: body.expectedRevision,
      expectedDraftRevision: body.expectedDraftRevision, plan };
    const fingerprint = requestFingerprint(immutableRequest);
    let head = await this.repository.getHead();
    const existing = await this.repository.readJson(path, head);
    if (existing) {
      const job = validateTransaction(existing.data);
      if (job.idempotencyHash !== idempotencyHash || job.requestFingerprint !== fingerprint) {
        throw conflict("Idempotency publication request mismatch");
      }
      return this.publicPublicationJob(job);
    }
    const snapshot = await this.sessionSnapshot(sessionId);
    head = snapshot.head;
    const session = snapshot.session;
    if (session.revision !== body.expectedRevision) throw conflict();
    if (session.lifecycle.state !== "incoming") throw conflict("Archived Source Session must be restored before publication");
    if (session.sourceState !== "available") throw conflict("Source Session audio is unavailable for publication");
    if ((await this.activePublications(session.id, head, null, workflow)).length) throw conflict(`Finish or discard the existing ${workflow} save before starting another`);
    const workflowState = session.workflows[workflow];
    const currentDraftRevision = workflowState.currentDraft?.revision || 0;
    if (currentDraftRevision !== body.expectedDraftRevision || plan.recipe.draft.revision !== body.expectedDraftRevision) {
      throw conflict("Announcement draft changed; reload before publication");
    }
    if (plan.recipe.sourceSessionRevision !== session.revision) throw conflict("Processor provenance is stale");
    const recipeTrackIds = plan.recipe.sources.map((source) => source.trackId);
    const draftPayload = workflow === "speaker" ? validateSpeakerDraftPayload(plan.recipe.draft.payload, session.sourceTracks.map((track) => track.trackId)) : validateAnnouncementDraftPayload(plan.recipe.draft.payload);
    const draftTrackIds = draftPayload.trackIds;
    if (!isDeepStrictEqual(recipeTrackIds, draftTrackIds)) throw new ValidationError(`${workflow} draft and recipe track order differ`);
    for (const source of plan.recipe.sources) {
      const track = session.sourceTracks.find((item) => item.trackId === source.trackId);
      const speakerIdentityMismatch = workflow === "speaker" &&
        (track?.ordinal !== source.ordinal || track?.originalName !== source.originalFilename);
      if (!track || speakerIdentityMismatch || track.blobId !== source.blobId || track.sizeBytes !== source.sizeBytes ||
          track.sha256 !== source.sha256 || track.mediaType !== source.mediaType) {
        throw conflict("Processor source provenance does not match Source Session");
      }
    }
    if (workflow === "announcement" && plan.recipe.processing.mode === "passthrough") {
      const source = session.sourceTracks.find((track) => track.trackId === recipeTrackIds[0]);
      if (!source || plan.sizeBytes !== source.sizeBytes || plan.sha256 !== source.sha256 ||
          plan.recipe.result.mediaType !== source.mediaType) {
        throw conflict("Passthrough result must be byte-identical to its single source track");
      }
    }
    if (workflowState.currentDraft) {
      const storedDraft = await this.repository.readJson(workflowState.currentDraft.path, head);
      const draft = storedDraft ? validateDraft(storedDraft.data) : null;
      const payloadSchema = workflow === "speaker" ? "speaker/v1" : "announcement/v1";
      const storedPayload = workflow === "speaker" ? validateSpeakerDraftPayload(draft?.payload, session.sourceTracks.map((track) => track.trackId)) : validateAnnouncementDraftPayload(draft?.payload);
      if (!draft || draft.draftRevision !== body.expectedDraftRevision || draft.payloadSchema !== payloadSchema ||
          !isDeepStrictEqual(storedPayload, plan.recipe.draft.payload)) {
        throw conflict(`${workflow} draft does not match the processed candidate`);
      }
    }
    if (workflow === "speaker") {
      if (plan.recipe.schemaVersion !== 2) throw conflict("Save the Speaker project before creating a new final version");
      const state = await this.readSpeakerProjectState(session.id, body.expectedDraftRevision, head);
      const linked = plan.recipe.projectState;
      const stateSources = state.sources.map(({ originalName, ...source }) => ({ ...source, originalFilename: originalName }));
      if (linked.sessionId !== session.id || linked.draftRevision !== state.draftRevision || linked.stateFingerprint !== state.stateFingerprint ||
          workflowState.currentDraft?.revision !== state.draftRevision || state.sourceSessionRevision !== session.revision ||
          !isDeepStrictEqual(plan.recipe.draft.payload, state.payload) ||
          !isDeepStrictEqual(plan.recipe.sources, stateSources)) {
        throw conflict("Speaker final does not match the current immutable project state");
      }
    }
    const allOutputs = WORKFLOWS.flatMap((name) => session.workflows[name].outputs);
    if (session.sourceTracks.some((track) => track.blobId === plan.blobId) ||
        allOutputs.some((output) => output.outputId === plan.outputId || output.blobId === plan.blobId)) {
      throw conflict("Publication output identity is already in use");
    }
    const timestamp = nowIso(this.clock);
    const reservedVersion = workflowState.nextVersion;
    const recipeSnapshot = (workflow === "speaker" ? validateSpeakerRecipe : validateAnnouncementRecipe)({
      schemaVersion: SCHEMA_VERSION, workflow, sessionId: session.id, outputId: plan.outputId,
      version: reservedVersion, processorVersion: plan.processorVersion, createdAt: timestamp, ...plan.recipe
    });
    const next = structuredClone(session);
    next.workflows[workflow].nextVersion++;
    if (!next.workflows[workflow].outputs.length) next.workflows[workflow].status = "in_progress";
    next.revision++;
    next.updatedAt = timestamp;
    const job = validateTransaction({
      schemaVersion: SCHEMA_VERSION, kind: "publication", transactionId, idempotencyHash, requestFingerprint: fingerprint,
      revision: 1, state: "uploading", sessionId: session.id, workflow, outputId: plan.outputId,
      blobId: plan.blobId, expectedRevision: session.revision, reservedSessionRevision: next.revision,
      reservedVersion, releaseId: session.storage.releaseId, releaseTag: session.storage.tag, plan,
      uploadedParts: [], recipeSnapshot, outputDescriptor: null, failure: null, createdAt: timestamp, updatedAt: timestamp
    });
    const catalogStored = await this.repository.readJson("catalog.json", head);
    const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
    await this.commitSession(head, next, catalog, `Reserve ${workflow} version ${reservedVersion} for ${session.id}`, { [path]: job });
    return this.publicPublicationJob(job);
  }

  beginAnnouncementPublication(sessionId, body) { return this.beginPublication(sessionId, body, "announcement"); }
  beginSpeakerPublication(sessionId, body) { return this.beginPublication(sessionId, body, "speaker"); }

  async uploadPublicationPart(transactionId, blobId, partNumber, bytes, suppliedHash, idempotencyKey, expectedWorkflow = null) {
    const id = assertUuid(blobId, "blobId");
    assertInteger(partNumber, 1, 9999, "partNumber");
    hashIdempotencyKey(idempotencyKey);
    if (!Buffer.isBuffer(bytes) || bytes.byteLength < 1 || bytes.byteLength > Math.min(this.acceptedPartBytes, MAX_PART_BYTES)) throw new ValidationError("Part body size is invalid");
    const hash = assertSha256(suppliedHash, "X-Part-SHA256");
    if (!sameDigest(digestBytes(bytes), hash)) throw new ValidationError("Part SHA-256 does not match its bytes");
    let { head, path, transaction } = await this.publicationSnapshot(transactionId);
    const observedRevision = transaction.revision;
    try {
      if (expectedWorkflow && transaction.workflow !== expectedWorkflow) throw notFound("Save job not found");
      if (transaction.state === "finalized") return { uploaded: true, finalized: true };
      if (["finalizing", "discarding", "discarded"].includes(transaction.state)) throw conflict("Publication job is not accepting parts");
      if (transaction.blobId !== id) throw new ValidationError("Blob does not belong to publication job");
      const planned = transaction.plan.parts.find((item) => item.partNumber === partNumber);
      if (!planned || planned.sizeBytes !== bytes.byteLength || !sameDigest(planned.sha256, hash)) throw new ValidationError("Part does not match publication plan");
      const already = transaction.uploadedParts.find((item) => item.partNumber === partNumber);
      if (already) {
        if (already.sizeBytes !== bytes.byteLength || !sameDigest(already.sha256, hash)) throw conflict("A different part already occupies this slot");
        if (transaction.failure !== null) {
          transaction = validateTransaction({ ...transaction, revision: transaction.revision + 1, failure: null, updatedAt: nowIso(this.clock) });
          await this.repository.commitJson(head, { [path]: transaction }, `Clear ${transaction.workflow} upload failure ${transactionId}`);
        }
        return { uploaded: true, assetId: already.assetId, downloadUrl: already.downloadUrl };
      }
      const name = assetName(id, partNumber);
      const assets = await this.repository.listReleaseAssets(transaction.releaseId);
      const matches = assets.filter((asset) => asset.name === name);
      if (matches.length > 1) throw conflict("Duplicate release assets occupy the planned slot");
      let asset = matches[0];
      if (asset) {
        if (!Number.isSafeInteger(asset.id) || asset.id < 1 || asset.size !== bytes.byteLength ||
            (asset.digest && !sameDigest(String(asset.digest).replace(/^sha256:/, ""), hash))) throw conflict("Existing release asset does not match planned part");
      } else {
        asset = await this.repository.uploadReleaseAsset(transaction.releaseId, name, bytes);
      }
      if (!Number.isSafeInteger(asset.id) || asset.id < 1 || asset.name !== name || asset.size !== bytes.byteLength ||
          (asset.digest && !sameDigest(String(asset.digest).replace(/^sha256:/, ""), hash))) throw new Error("GitHub asset integrity response did not match upload");
      transaction = structuredClone(transaction);
      transaction.state = "uploading";
      transaction.revision++;
      transaction.failure = null;
      transaction.updatedAt = nowIso(this.clock);
      transaction.uploadedParts.push({ blobId: id, partNumber, assetName: name, sizeBytes: bytes.byteLength, sha256: hash,
        assetId: asset.id, downloadUrl: canonicalReleaseAssetUrl(transaction.releaseTag, name) });
      transaction.uploadedParts.sort((left, right) => left.partNumber - right.partNumber);
      transaction = validateTransaction(transaction);
      await this.repository.commitJson(head, { [path]: transaction }, `Record ${transaction.workflow} part ${transaction.sessionId} ${name}`);
      return { uploaded: true, assetId: asset.id, downloadUrl: canonicalReleaseAssetUrl(transaction.releaseTag, name) };
    } catch (error) {
      await this.persistPublicationFailure(transactionId, "upload", observedRevision);
      throw error;
    }
  }

  uploadAnnouncementPart(...args) { return this.uploadPublicationPart(...args, "announcement"); }
  uploadSpeakerPart(...args) { return this.uploadPublicationPart(...args, "speaker"); }

  async finalizePublication(transactionId, expectedWorkflow = null) {
    let snapshot = await this.publicationSnapshot(transactionId);
    if (expectedWorkflow && snapshot.transaction.workflow !== expectedWorkflow) throw notFound("Save job not found");
    if (snapshot.transaction.state === "finalized") return { job: this.publicPublicationJob(snapshot.transaction),
      output: structuredClone(snapshot.transaction.outputDescriptor), idempotent: true };
    if (["discarding", "discarded"].includes(snapshot.transaction.state)) throw conflict("Publication job is being discarded or was discarded");
    if (snapshot.transaction.uploadedParts.length !== snapshot.transaction.plan.parts.length) throw conflict("All planned parts must upload before finalization");
    if (snapshot.transaction.state !== "finalizing") {
      const claimed = validateTransaction({ ...snapshot.transaction, state: "finalizing", revision: snapshot.transaction.revision + 1,
        failure: null, updatedAt: nowIso(this.clock) });
      await this.repository.commitJson(snapshot.head, { [snapshot.path]: claimed },
        `Claim ${snapshot.transaction.workflow} finalization ${transactionId}`);
      snapshot = await this.publicationSnapshot(transactionId);
    }
    let { head, path, transaction } = snapshot;
    const observedRevision = transaction.revision;
    try {
      const assets = await this.repository.listReleaseAssets(transaction.releaseId);
      const logicalHasher = createHash("sha256");
      let logicalBytes = 0;
      for (const uploaded of transaction.uploadedParts) {
        const asset = assets.find((item) => item.id === uploaded.assetId && item.name === uploaded.assetName);
        if (!asset || asset.size !== uploaded.sizeBytes ||
            (asset.digest && !sameDigest(String(asset.digest).replace(/^sha256:/, ""), uploaded.sha256))) {
          throw conflict(`${transaction.workflow} assets failed final integrity verification`);
        }
        const bytes = await this.repository.downloadReleaseAsset(uploaded.assetId);
        if (bytes.byteLength !== uploaded.sizeBytes || !sameDigest(digestBytes(bytes), uploaded.sha256)) {
          throw conflict(`${transaction.workflow} asset bytes failed final integrity verification`);
        }
        logicalHasher.update(bytes);
        logicalBytes += bytes.byteLength;
      }
      if (logicalBytes !== transaction.plan.sizeBytes || logicalHasher.digest("hex") !== transaction.plan.sha256) {
        throw conflict(`${transaction.workflow} logical result failed final integrity verification`);
      }
      ({ head, path, transaction } = await this.publicationSnapshot(transactionId));
      if (transaction.state === "finalized") return { job: this.publicPublicationJob(transaction),
        output: structuredClone(transaction.outputDescriptor), idempotent: true };
      if (transaction.state !== "finalizing") throw conflict("Publication finalization no longer owns this job");
      const storedSession = await this.repository.readJson(sessionPath(transaction.sessionId), head);
      if (!storedSession || storedSession.data?.kind === "deletion_tombstone") throw notFound();
      const session = validateSourceSession(storedSession.data);
      if (session.revision !== transaction.reservedSessionRevision) throw conflict("Source Session changed after version reservation");
      if (session.lifecycle.state !== "incoming") throw conflict(`Archived Source Session cannot finalize a new ${transaction.workflow} output`);
      const recipeRef = recipePath(session.id, transaction.outputId, transaction.workflow);
      const existingRecipe = await this.repository.readJson(recipeRef, head);
      const validateRecipe = transaction.workflow === "speaker" ? validateSpeakerRecipe : validateAnnouncementRecipe;
      if (existingRecipe && !isDeepStrictEqual(validateRecipe(existingRecipe.data), transaction.recipeSnapshot)) {
        throw conflict(`Immutable ${transaction.workflow} recipe already exists with different content`);
      }
      const parts = transaction.plan.parts.map((part) => {
        const uploaded = transaction.uploadedParts.find((item) => item.partNumber === part.partNumber);
        if (!uploaded) throw conflict("Publication is incomplete");
        return { partNumber: part.partNumber, sizeBytes: part.sizeBytes, sha256: part.sha256, assetName: part.assetName,
          assetId: uploaded.assetId, downloadUrl: uploaded.downloadUrl };
      });
      const output = {
        outputId: transaction.outputId, version: transaction.reservedVersion, sessionId: session.id,
        createdAt: transaction.recipeSnapshot.createdAt, blobId: transaction.blobId, sizeBytes: transaction.plan.sizeBytes,
        sha256: transaction.plan.sha256, parts, recipeSnapshotRef: recipeRef, processorVersion: transaction.plan.processorVersion
      };
      const next = structuredClone(session);
      if (!next.workflows[transaction.workflow].outputs.some((item) => item.outputId === output.outputId)) next.workflows[transaction.workflow].outputs.push(output);
      next.workflows[transaction.workflow].outputs.sort((left, right) => left.version - right.version);
      next.workflows[transaction.workflow].status = "result_ready";
      next.revision++;
      next.updatedAt = nowIso(this.clock);
      transaction = validateTransaction({ ...transaction, state: "finalized", revision: transaction.revision + 1,
        outputDescriptor: output, failure: null, updatedAt: nowIso(this.clock) });
      const catalogStored = await this.repository.readJson("catalog.json", head);
      const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
      await this.commitSession(head, next, catalog, `Finalize ${transaction.workflow} version ${output.version} for ${session.id}`, {
        [recipeRef]: transaction.recipeSnapshot,
        [path]: transaction
      });
      return { job: this.publicPublicationJob(transaction), output: structuredClone(output), idempotent: false };
    } catch (error) {
      await this.persistPublicationFailure(transactionId, "finalize", observedRevision);
      throw error;
    }
  }

  finalizeAnnouncementPublication(transactionId) { return this.finalizePublication(transactionId, "announcement"); }
  finalizeSpeakerPublication(transactionId) { return this.finalizePublication(transactionId, "speaker"); }

  async cancelPublication(transactionId, body, discard = false, expectedWorkflow = null) {
    assertExactKeys(body, ["idempotencyKey"], discard ? "discard publication" : "cancel publication");
    hashIdempotencyKey(body.idempotencyKey);
    let { head, path, transaction } = await this.publicationSnapshot(transactionId);
    if (expectedWorkflow && transaction.workflow !== expectedWorkflow) throw notFound("Save job not found");
    if (transaction.state === "finalized") throw conflict("Finalized publication cannot be cancelled");
    if (transaction.state === "discarded") return { job: this.publicPublicationJob(transaction), idempotent: true };
    if (transaction.state === "discarding" && !discard) throw conflict("Publication job is discarding");
    if (!discard) {
      if (transaction.state === "cancelled") return { job: this.publicPublicationJob(transaction), idempotent: true };
      transaction = validateTransaction({ ...transaction, state: "cancelled", revision: transaction.revision + 1, updatedAt: nowIso(this.clock) });
      await this.repository.commitJson(head, { [path]: transaction }, `Cancel ${transaction.workflow} save ${transactionId}`);
      return { job: this.publicPublicationJob(transaction), idempotent: false };
    }
    if (transaction.state !== "discarding") {
      transaction = validateTransaction({ ...transaction, state: "discarding", revision: transaction.revision + 1,
        failure: null, updatedAt: nowIso(this.clock) });
      await this.repository.commitJson(head, { [path]: transaction }, `Claim ${transaction.workflow} discard ${transactionId}`);
    }
    ({ head, path, transaction } = await this.publicationSnapshot(transactionId));
    if (transaction.state === "finalized") throw conflict("Finalized publication cannot be discarded");
    if (transaction.state === "discarded") return { job: this.publicPublicationJob(transaction), idempotent: true };
    if (transaction.state !== "discarding") throw conflict("Publication discard no longer owns this job");
    for (const part of transaction.uploadedParts) await this.repository.deleteAsset(part.assetId);
    ({ head, path, transaction } = await this.publicationSnapshot(transactionId));
    if (transaction.state === "discarded") return { job: this.publicPublicationJob(transaction), idempotent: true };
    if (transaction.state !== "discarding") throw conflict("Publication discard no longer owns this job");
    transaction = validateTransaction({ ...transaction, state: "discarded", revision: transaction.revision + 1,
      failure: null, updatedAt: nowIso(this.clock) });
    const storedSession = await this.repository.readJson(sessionPath(transaction.sessionId), head);
    const session = storedSession && storedSession.data?.kind !== "deletion_tombstone" ? validateSourceSession(storedSession.data) : null;
    const otherActive = await this.activePublications(transaction.sessionId, head, transaction.transactionId);
    if (session && session.revision === transaction.reservedSessionRevision && !session.workflows[transaction.workflow].outputs.length &&
        session.workflows[transaction.workflow].status === "in_progress" && !otherActive.length) {
      const next = structuredClone(session);
      next.workflows[transaction.workflow].status = next.workflows[transaction.workflow].currentDraft ? "in_progress" : "new";
      next.revision++;
      next.updatedAt = nowIso(this.clock);
      const catalogStored = await this.repository.readJson("catalog.json", head);
      const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
      await this.commitSession(head, next, catalog, `Discard ${transaction.workflow} save ${transactionId}`, { [path]: transaction });
      return { job: this.publicPublicationJob(transaction), session: publicSession(next), idempotent: false };
    }
    await this.repository.commitJson(head, { [path]: transaction }, `Discard ${transaction.workflow} save ${transactionId}`);
    return { job: this.publicPublicationJob(transaction), idempotent: false };
  }

  cancelAnnouncementPublication(transactionId, body, discard = false) { return this.cancelPublication(transactionId, body, discard, "announcement"); }
  cancelSpeakerPublication(transactionId, body, discard = false) { return this.cancelPublication(transactionId, body, discard, "speaker"); }

  async getAnnouncementPublication(transactionId) {
    const transaction = (await this.publicationSnapshot(transactionId)).transaction;
    if (transaction.workflow !== "announcement") throw notFound("Announcement publication not found");
    return this.publicPublicationJob(transaction);
  }


  async getSpeakerPublication(transactionId) {
    const transaction = (await this.publicationSnapshot(transactionId)).transaction;
    if (transaction.workflow !== "speaker") throw notFound("Speaker save not found");
    return this.publicPublicationJob(transaction);
  }

  async assertZoomIngestion(transaction, head, recovery = null, revision = undefined) {
    if (transaction.origin !== 'zoom_cloud') return;
    const stored = await this.repository.readJson(importPath(transaction.zoomImportId), head);
    const r = stored && validateImport(stored.data);
    if (!r || r.transactionId !== transaction.transactionId || transaction.sessionId !== r.transactionId ||
        transaction.idempotencyHash !== hashIdempotencyKey(r.idempotencyKey) || transaction.title !== r.title ||
        transaction.recordedAt !== r.recordedAt || transaction.supersedesSessionId !== null ||
        !isDeepStrictEqual(transaction.plan, r.plan) || !['bound', 'completed'].includes(r.state)) throw conflict('Zoom import linkage is invalid');
    if (recovery !== ACCEPTED_ZOOM_RECOVERY) {
      if (!this.zoomContextGuard) throw conflict('Active Zoom connection cannot be verified');
      return this.zoomContextGuard(r, head, revision);
    }
  }

  async beginIngestion(body, zoomImportId = null, settingsRevision = undefined) {
    assertExactKeys(body, ["schemaVersion", "idempotencyKey", "title", "recordedAt", "origin", "supersedesSessionId", "plan"], "begin ingestion");
    if (body.schemaVersion !== SCHEMA_VERSION) throw new ValidationError("Unsupported ingestion schema");
    const idempotencyHash = hashIdempotencyKey(body.idempotencyKey);
    const transactionId = uuidFromIdempotencyKey(body.idempotencyKey);
    const path = transactionPath("ingest", transactionId);
    const title = safeTitle(body.title);
    const recordedAt = body.recordedAt === null ? null : assertTimestamp(body.recordedAt, "recordedAt");
    if (!["manual", "device"].includes(body.origin) && !(body.origin === "zoom_cloud" && zoomImportId)) throw new ValidationError("Browser ingestion origin is invalid");
    if (zoomImportId && (body.origin !== "zoom_cloud" || body.supersedesSessionId !== null)) throw new ValidationError("Zoom ingestion origin/linkage is invalid");
    const supersedesSessionId = body.supersedesSessionId === null ? null : assertUuid(body.supersedesSessionId, "supersedesSessionId");
    const plan = validateIngestionPlan(body.plan, this.acceptedPartBytes);
    const immutableRequest = { title, recordedAt, origin: body.origin, supersedesSessionId, plan };
    let head = await this.repository.getHead();
    let zoomSettingsRevision = settingsRevision;
    const assertZoomReservation = async ref => {
      if (!zoomImportId) return;
      const record = await this.repository.readJson(importPath(zoomImportId), ref);
      const r = record && validateImport(record.data);
      if (r) {
        if (!this.zoomContextGuard) throw conflict('Active Zoom connection cannot be verified');
        const context = await this.zoomContextGuard(r, ref, zoomSettingsRevision);
        zoomSettingsRevision = context.settings.revision;
      }
      if (!r || !['bound', 'completed'].includes(r.state) || r.idempotencyKey !== body.idempotencyKey ||
          r.transactionId !== transactionId || !isDeepStrictEqual(r.plan, plan) || r.title !== title || r.recordedAt !== recordedAt) throw conflict('Zoom reservation does not match ingestion');
    };
    await assertZoomReservation(head);
    const existing = await this.repository.readJson(path, head);
    if (existing) {
      const transaction = validateTransaction(existing.data);
      if (transaction.idempotencyHash !== idempotencyHash || !sameIngestionRequest(transaction, immutableRequest)) {
        throw conflict("Idempotency transaction request mismatch");
      }
      await assertZoomReservation(await this.repository.getHead());
      return { transactionId, sessionId: transaction.sessionId, releaseId: transaction.releaseId, state: transaction.state };
    }
    const sessionId = transactionId;
    const releaseTag = `audio-session-${sessionId}`;
    await assertZoomReservation(await this.repository.getHead());
    const release = await this.repository.createDraftRelease(releaseTag);
    head = await this.repository.getHead();
    await assertZoomReservation(head);
    const raced = await this.repository.readJson(path, head);
    if (raced) {
      const transaction = validateTransaction(raced.data);
      if (transaction.idempotencyHash !== idempotencyHash || !sameIngestionRequest(transaction, immutableRequest)) {
        throw conflict("Idempotency transaction request mismatch");
      }
      await assertZoomReservation(await this.repository.getHead());
      return { transactionId, sessionId: transaction.sessionId, releaseId: transaction.releaseId, state: transaction.state };
    }
    const timestamp = nowIso(this.clock);
    const transaction = {
      schemaVersion: SCHEMA_VERSION, kind: "ingestion", transactionId, idempotencyHash, revision: 1, state: "uploading",
      sessionId, releaseId: release.id, releaseTag, title, recordedAt, origin: body.origin, supersedesSessionId,
      plan, uploadedParts: [], stagedManifest: null, createdAt: timestamp, updatedAt: timestamp,
      ...(zoomImportId ? { zoomImportId } : {})
    };
    await assertZoomReservation(await this.repository.getHead());
    await this.repository.commitJson(head, { [path]: transaction }, `Begin audio ingestion ${sessionId}`);
    await assertZoomReservation(await this.repository.getHead());
    return { transactionId, sessionId, releaseId: release.id, state: transaction.state };
  }

  async ingestionSnapshot(transactionId) {
    const head = await this.repository.getHead();
    const path = transactionPath("ingest", transactionId);
    const stored = await this.repository.readJson(path, head);
    if (!stored || stored.data?.kind !== "ingestion") throw notFound("Ingestion transaction not found");
    return { head, path, transaction: validateTransaction(stored.data) };
  }

  async uploadPart(transactionId, blobId, partNumber, bytes, suppliedHash, idempotencyKey) {
    const id = assertUuid(blobId, "blobId");
    assertInteger(partNumber, 1, 9999, "partNumber");
    hashIdempotencyKey(idempotencyKey);
    if (!Buffer.isBuffer(bytes) || bytes.byteLength < 1 || bytes.byteLength > Math.min(this.acceptedPartBytes, MAX_PART_BYTES)) throw new ValidationError("Part body size is invalid");
    const hash = assertSha256(suppliedHash, "X-Part-SHA256");
    const actual = digestBytes(bytes);
    if (!sameDigest(hash, actual)) throw new ValidationError("Part SHA-256 does not match its bytes");
    let { head, path, transaction } = await this.ingestionSnapshot(transactionId);
    const context = await this.assertZoomIngestion(transaction, head);
    const guard = async () => this.assertZoomIngestion(transaction, await this.repository.getHead(), null, context?.settings.revision);
    await guard();
    if (!["uploading", "staged"].includes(transaction.state)) {
      if (transaction.state === "finalized") return { uploaded: true, finalized: true };
      throw conflict("Ingestion is not accepting parts");
    }
    const track = transaction.plan.tracks.find((item) => item.blobId === id);
    const planned = track?.parts.find((item) => item.partNumber === partNumber);
    if (!planned || planned.sizeBytes !== bytes.byteLength || !sameDigest(planned.sha256, hash)) throw new ValidationError("Part does not match ingestion plan");
    const already = transaction.uploadedParts.find((item) => item.blobId === id && item.partNumber === partNumber);
    if (already) {
      if (already.sizeBytes !== bytes.byteLength || !sameDigest(already.sha256, hash)) throw conflict("A different part already occupies this slot");
      return { uploaded: true, assetId: already.assetId, downloadUrl: already.downloadUrl };
    }
    const name = assetName(id, partNumber);
    const assets = await this.repository.listReleaseAssets(transaction.releaseId);
    const matchingAssets = assets.filter((item) => item.name === name);
    if (matchingAssets.length > 1) throw conflict("Duplicate release assets occupy the planned slot");
    let asset = matchingAssets[0];
    if (asset) {
      if (!Number.isSafeInteger(asset.id) || asset.id < 1 || asset.size !== bytes.byteLength ||
          (asset.digest && !sameDigest(String(asset.digest).replace(/^sha256:/, ""), hash))) {
        throw conflict("Existing release asset does not match the planned part");
      }
    } else {
      await guard();
      asset = await this.repository.uploadReleaseAsset(transaction.releaseId, name, bytes);
    }
    if (!Number.isSafeInteger(asset.id) || asset.id < 1 || asset.name !== name || asset.size !== bytes.byteLength ||
        (asset.digest && !sameDigest(String(asset.digest).replace(/^sha256:/, ""), hash))) {
      throw new Error("GitHub asset integrity response did not match upload");
    }
    const downloadUrl = canonicalReleaseAssetUrl(transaction.releaseTag, name);
    transaction = structuredClone(transaction);
    transaction.revision++;
    transaction.updatedAt = nowIso(this.clock);
    transaction.uploadedParts.push({ blobId: id, partNumber, assetName: name, sizeBytes: bytes.byteLength, sha256: hash, assetId: asset.id, downloadUrl });
    transaction.uploadedParts.sort((left, right) => left.blobId.localeCompare(right.blobId) || left.partNumber - right.partNumber);
    await guard();
    await this.repository.commitJson(head, { [path]: transaction }, `Record audio part ${transaction.sessionId} ${name}`);
    await guard();
    return { uploaded: true, assetId: asset.id, downloadUrl };
  }

  buildManifest(transaction) {
    const timestamp = nowIso(this.clock);
    const sourceTracks = transaction.plan.tracks.map((track) => ({
      ...track,
      parts: track.parts.map((part) => {
        const uploaded = transaction.uploadedParts.find((item) => item.blobId === track.blobId && item.partNumber === part.partNumber);
        if (!uploaded) throw conflict("Ingestion is incomplete");
        if (uploaded.downloadUrl !== canonicalReleaseAssetUrl(transaction.releaseTag, uploaded.assetName)) {
          throw conflict("Ingestion contains a non-canonical asset URL");
        }
        return { ...part, assetId: uploaded.assetId, downloadUrl: uploaded.downloadUrl };
      })
    }));
    return {
      schemaVersion: SCHEMA_VERSION, revision: 1, id: transaction.sessionId, title: transaction.title, recordedAt: transaction.recordedAt,
      createdAt: transaction.createdAt, updatedAt: timestamp, origin: { kind: transaction.origin, externalId: transaction.zoomImportId || null },
      storage: { releaseId: transaction.releaseId, tag: transaction.releaseTag }, lifecycle: { state: "incoming" },
      sourceState: "available", sourceTracks, deletedSources: null,
      workflows: { announcement: workflowState("announcement"), speaker: workflowState("speaker") },
      relations: { supersedesSessionId: transaction.supersedesSessionId, supersededBySessionId: null },
      transaction: { state: "finalized", id: transaction.transactionId }
    };
  }

  async finalizeIngestion(transactionId, recovery = null, settingsRevision = undefined) {
    let { head, path, transaction } = await this.ingestionSnapshot(transactionId);
    const context = await this.assertZoomIngestion(transaction, head, recovery, settingsRevision);
    const guard = async () => this.assertZoomIngestion(transaction, await this.repository.getHead(), recovery, context?.settings.revision);
    await guard();
    const existing = await this.repository.readJson(sessionPath(transaction.sessionId), head);
    if (existing && existing.data?.kind !== "deletion_tombstone") {
      const session = validateSourceSession(existing.data);
      if (transaction.origin === 'zoom_cloud' && (session.id !== transaction.sessionId || session.origin.kind !== 'zoom_cloud' || session.origin.externalId !== transaction.zoomImportId || session.sourceState !== 'available')) throw conflict('Zoom source linkage is invalid');
      await guard();
      return { session: publicSession(session), idempotent: true };
    }
    if (existing?.data?.kind === 'deletion_tombstone' || !['uploading', 'staged'].includes(transaction.state)) throw conflict('Ingestion cannot be finalized');
    const requiredCount = transaction.plan.tracks.reduce((sum, track) => sum + track.parts.length, 0);
    if (transaction.uploadedParts.length !== requiredCount) throw conflict("All planned parts must upload before finalization");
    // Count alone cannot establish completeness or exact accepted-part linkage.
    const slots = new Set(), assetIds = new Set();
    for (const uploaded of transaction.uploadedParts) {
      const track = transaction.plan.tracks.find(t => t.blobId === uploaded.blobId);
      const part = track?.parts.find(p => p.partNumber === uploaded.partNumber);
      const slot = `${uploaded.blobId}:${uploaded.partNumber}`;
      if (!part || slots.has(slot) || assetIds.has(uploaded.assetId) || part.sizeBytes !== uploaded.sizeBytes || part.sha256 !== uploaded.sha256 ||
          uploaded.assetName !== assetName(uploaded.blobId, uploaded.partNumber) || uploaded.downloadUrl !== canonicalReleaseAssetUrl(transaction.releaseTag, uploaded.assetName)) throw conflict('Accepted parts do not match the exact plan');
      slots.add(slot); assetIds.add(uploaded.assetId);
    }
    const assets = await this.repository.listReleaseAssets(transaction.releaseId);
    for (const uploaded of transaction.uploadedParts) {
      const asset = assets.find((item) => item.id === uploaded.assetId && item.name === uploaded.assetName);
      if (!asset || assets.filter(a => a.name === uploaded.assetName).length !== 1 || asset.size !== uploaded.sizeBytes ||
          (asset.digest && !sameDigest(String(asset.digest).replace(/^sha256:/, ""), uploaded.sha256))) {
        throw conflict("Release assets failed final integrity verification");
      }
    }
    if (transaction.origin === 'zoom_cloud') {
      for (const track of transaction.plan.tracks) {
        const whole = createHash('sha256'); let header = Buffer.alloc(0);
        for (const part of track.parts) {
          const uploaded = transaction.uploadedParts.find(p => p.blobId === track.blobId && p.partNumber === part.partNumber);
          const bytes = await this.repository.downloadReleaseAsset(uploaded.assetId);
          if (bytes.length !== part.sizeBytes || digestBytes(bytes) !== part.sha256) throw conflict('Stored Zoom M4A part integrity failed');
          if (header.length < 8) header = Buffer.concat([header, bytes.subarray(0, 8 - header.length)]);
          whole.update(bytes);
        }
        if (header.toString('ascii', 4, 8) !== 'ftyp' || whole.digest('hex') !== track.sha256) throw conflict('Stored Zoom whole-file integrity failed');
      }
    }
    if (transaction.state === "uploading") {
      transaction = structuredClone(transaction);
      transaction.state = "staged";
      transaction.revision++;
      transaction.updatedAt = nowIso(this.clock);
      transaction.stagedManifest = this.buildManifest(transaction);
      await guard();
      await this.repository.commitJson(head, { [path]: transaction }, `Stage audio session ${transaction.sessionId}`);
      ({ head, transaction } = await this.ingestionSnapshot(transactionId));
    }
    if (transaction.state !== 'staged') throw conflict('Ingestion finalization no longer owns this transaction');
    const session = validateSourceSession(transaction.stagedManifest || this.buildManifest(transaction));
    if (transaction.origin === 'zoom_cloud') {
      const expected = this.buildManifest(transaction);
      if (!isDeepStrictEqual({ ...session, updatedAt: null }, { ...expected, updatedAt: null })) throw conflict('Staged Zoom manifest differs from the accepted plan');
    }
    await guard();
    await this.repository.publishRelease(transaction.releaseId);
    const catalogStored = await this.repository.readJson("catalog.json", head);
    const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
    const nextCatalog = this.catalogWithSession(catalog, session);
    await guard();
    transaction = { ...transaction, state: "finalized", revision: transaction.revision + 1, updatedAt: nowIso(this.clock), stagedManifest: null };
    await this.repository.commitJson(head, {
      [sessionPath(session.id)]: session,
      "catalog.json": nextCatalog,
      [path]: transaction,
      ...(transaction.zoomImportId ? { [importPath(transaction.zoomImportId)]: {
        ...validateImport((await this.repository.readJson(importPath(transaction.zoomImportId), head)).data),
        state: 'completed', revision: (await this.repository.readJson(importPath(transaction.zoomImportId), head)).data.revision + 1
      } } : {})
    }, `Finalize audio session ${session.id}`);
    await guard();
    return { session: publicSession(session), idempotent: false };
  }

  catalogWithSession(catalog, session) {
    const entries = catalog.entries.filter((entry) => entry.id !== session.id);
    entries.push(catalogEntry(session));
    entries.sort((left, right) => left.id.localeCompare(right.id));
    return { schemaVersion: SCHEMA_VERSION, revision: catalog.revision + 1, updatedAt: nowIso(this.clock), entries };
  }

  async commitSession(head, session, catalog, message, extraFiles = {}) {
    validateSourceSession(session);
    const nextCatalog = this.catalogWithSession(catalog, session);
    await this.repository.commitJson(head, { [sessionPath(session.id)]: session, "catalog.json": nextCatalog, ...extraFiles }, message);
    return publicSession(session);
  }

  async mutateSession(sessionId, expectedRevision, mutation, message, extraFiles = {}) {
    const { head, session } = await this.sessionSnapshot(sessionId);
    assertInteger(expectedRevision, 1, Number.MAX_SAFE_INTEGER, "expectedRevision");
    if (session.revision !== expectedRevision) throw conflict();
    const catalogStored = await this.repository.readJson("catalog.json", head);
    const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
    const next = structuredClone(session);
    mutation(next);
    next.revision++;
    next.updatedAt = nowIso(this.clock);
    return this.commitSession(head, next, catalog, message, extraFiles);
  }

  async updateMetadata(sessionId, body) {
    assertExactKeys(body, ["expectedRevision", "patch", "idempotencyKey"], "metadata update");
    hashIdempotencyKey(body.idempotencyKey);
    assertExactKeys(body.patch, ["title", "recordedAt", "supersedesSessionId", "supersededBySessionId"], "metadata patch");
    return this.mutateSession(sessionId, body.expectedRevision, (session) => {
      if (Object.hasOwn(body.patch, "title")) session.title = safeTitle(body.patch.title);
      if (Object.hasOwn(body.patch, "recordedAt")) session.recordedAt = body.patch.recordedAt === null ? null : assertTimestamp(body.patch.recordedAt, "recordedAt");
      for (const key of ["supersedesSessionId", "supersededBySessionId"]) if (Object.hasOwn(body.patch, key)) {
        session.relations[key] = body.patch[key] === null ? null : assertUuid(body.patch[key], key);
      }
    }, `Update audio session metadata ${sessionId}`);
  }

  async updateWorkflow(sessionId, workflow, body) {
    if (!WORKFLOWS.includes(workflow)) throw new ValidationError("Unknown workflow");
    assertExactKeys(body, ["expectedRevision", "status", "idempotencyKey"], "workflow update");
    hashIdempotencyKey(body.idempotencyKey);
    if (!["new", "in_progress"].includes(body.status)) throw new ValidationError("S08A cannot manually set result_ready");
    return this.mutateSession(sessionId, body.expectedRevision, (session) => { session.workflows[workflow].status = body.status; },
      `Update ${workflow} workflow ${sessionId}`);
  }

  async setLifecycle(sessionId, target, body) {
    assertExactKeys(body, ["expectedRevision", "idempotencyKey"], "lifecycle update");
    hashIdempotencyKey(body.idempotencyKey);
    if (!["incoming", "archived"].includes(target)) throw new ValidationError("Invalid lifecycle");
    if (target === "archived" && (await this.activePublications(sessionId)).length) {
      throw conflict("Finish or discard pending result saves before archiving");
    }
    return this.mutateSession(sessionId, body.expectedRevision, (session) => { session.lifecycle.state = target; }, `${target} audio session ${sessionId}`);
  }

  async loadDraft(sessionId, workflow) {
    const path = draftPath(sessionId, workflow);
    const head = await this.repository.getHead();
    const stored = await this.repository.readJson(path, head);
    return stored ? validateDraft(stored.data) : null;
  }

  projectSources(session, trackOrder = session.sourceTracks.map((track) => track.trackId)) {
    const byId = new Map(session.sourceTracks.map((track) => [track.trackId, track]));
    return trackOrder.map((id) => byId.get(id)).map(({ trackId, blobId, ordinal, originalName, mediaType, sizeBytes, sha256 }) =>
      ({ trackId, blobId, ordinal, originalName, mediaType, sizeBytes, sha256 }));
  }

  createSpeakerProjectState(session, draftRevision, sourceSessionRevision, savedAt, payload, sources = this.projectSources(session, payload.trackIds)) {
    const state = {
      schemaVersion: 1,
      sessionId: session.id,
      workflow: "speaker",
      draftRevision,
      sourceSessionRevision,
      savedAt,
      payloadSchema: "speaker/v1",
      payload: validateSpeakerDraftPayload(payload, sources.map((source) => source.trackId)),
      sources: structuredClone(sources),
      stateFingerprint: "0".repeat(64)
    };
    state.stateFingerprint = computeProjectStateFingerprint(state);
    return validateProjectState(state);
  }

  async readSpeakerProjectState(sessionId, draftRevision, head = null) {
    const path = projectStatePath(sessionId, draftRevision);
    const ref = head || await this.repository.getHead();
    const stored = await this.repository.readJson(path, ref);
    if (!stored) throw notFound("Speaker project state not found");
    try {
      const state = validateProjectState(stored.data);
      if (state.sessionId !== sessionId || state.draftRevision !== draftRevision) throw new Error("identity mismatch");
      return state;
    } catch {
      throw conflict("Speaker project state failed validation");
    }
  }

  async speakerProjectHistory(sessionId) {
    const { head, session } = await this.sessionSnapshot(sessionId);
    const prefix = `project-states/${session.id}/speaker/`;
    const items = (await this.repository.listJson("project-states/", head)).filter((item) => item.path.startsWith(prefix));
    const states = [];
    for (const item of items) {
      const match = new RegExp(`^project-states/${session.id}/speaker/([1-9][0-9]*)\\.json$`).exec(item.path);
      if (!match || item.invalid) throw conflict("Speaker project history contains an invalid state");
      let state;
      try { state = validateProjectState(item.data); } catch { throw conflict("Speaker project history contains an invalid state"); }
      if (state.sessionId !== session.id || state.draftRevision !== Number(match[1])) throw conflict("Speaker project state identity mismatch");
      states.push(state);
    }
    states.sort((left, right) => right.draftRevision - left.draftRevision);
    if (new Set(states.map((item) => item.draftRevision)).size !== states.length) throw conflict("Speaker project history contains duplicate revisions");
    const finals = new Map(states.map((item) => [item.draftRevision, []]));
    for (const output of session.workflows.speaker.outputs) {
      const stored = await this.repository.readJson(recipePath(session.id, output.outputId, "speaker"), head);
      if (!stored) throw conflict("Speaker recipe is missing");
      let recipe;
      try { recipe = validateSpeakerRecipe(stored.data); } catch { throw conflict("Speaker recipe failed validation"); }
      if (recipe.schemaVersion === 2) {
        const linked = states.find((item) => item.draftRevision === recipe.projectState.draftRevision);
        if (!linked || recipe.projectState.sessionId !== session.id || recipe.projectState.stateFingerprint !== linked.stateFingerprint) {
          throw conflict("Speaker final project-state lineage mismatch");
        }
        finals.get(linked.draftRevision).push({ outputId: output.outputId, version: output.version, createdAt: output.createdAt });
      }
    }
    for (const linked of finals.values()) linked.sort((a, b) => b.version - a.version);
    const currentDraftRevision = session.workflows.speaker.currentDraft?.revision || null;
    return {
      schemaVersion: 1,
      sessionId: session.id,
      workflow: "speaker",
      currentDraftRevision,
      lifecycle: session.lifecycle.state,
      sourceState: session.sourceState,
      states: states.map((item) => ({
        draftRevision: item.draftRevision,
        savedAt: item.savedAt,
        current: item.draftRevision === currentDraftRevision,
        canonicalSourcesAvailable: session.sourceState === "available",
        canonicalEditingAvailable: session.sourceState === "available" && session.lifecycle.state === "incoming",
        stateFingerprint: item.stateFingerprint,
        finalVersions: finals.get(item.draftRevision)
      }))
    };
  }

  async getSpeakerProjectState(sessionId, draftRevision) {
    await this.sessionSnapshot(sessionId);
    return this.readSpeakerProjectState(sessionId, draftRevision);
  }

  remapSpeakerPayload(payload, sourceIds, targetIds) {
    if (sourceIds.length !== targetIds.length) throw conflict("Replacement source track count differs");
    const mapping = new Map(sourceIds.map((id, index) => [id, targetIds[index]]));
    const remap = (id) => {
      const next = mapping.get(id);
      if (!next) throw conflict("Speaker project references an unknown source track");
      return next;
    };
    const next = structuredClone(payload);
    next.trackIds = next.trackIds.map(remap);
    next.excludedTrackIds = next.excludedTrackIds.map(remap);
    for (const item of [...next.trackSilenceRegions, ...next.trackProcessing]) item.trackId = remap(item.trackId);
    return validateSpeakerDraftPayload(next, targetIds);
  }

  async continuationSource(session, body, head) {
    if (body.sourceDraftRevision !== null) {
      const state = await this.readSpeakerProjectState(session.id, body.sourceDraftRevision, head);
      return { payload: state.payload, sources: state.sources };
    }
    const metadata = await this.getSpeakerOutput(session.id, body.sourceOutputId);
    const recipe = metadata.recipe;
    if (recipe.schemaVersion === 2) {
      const state = await this.readSpeakerProjectState(session.id, recipe.projectState.draftRevision, head);
      if (state.stateFingerprint !== recipe.projectState.stateFingerprint) throw conflict("Speaker final project-state lineage mismatch");
      return { payload: state.payload, sources: state.sources };
    }
    return {
      payload: recipe.draft.payload,
      sources: recipe.sources.map(({ trackId, blobId, ordinal, originalFilename: originalName, mediaType, sizeBytes, sha256 }) =>
        ({ trackId, blobId, ordinal, originalName, mediaType, sizeBytes, sha256 }))
    };
  }

  projectSourcesBelongToSession(sources, session) {
    const canonical = session.sourceState === "available" ? session.sourceTracks : session.deletedSources?.tracks;
    if (!Array.isArray(sources) || !Array.isArray(canonical) || sources.length !== canonical.length) return false;
    return sources.every((source) => {
      const track = canonical.find((item) => item.trackId === source.trackId);
      if (!track || source.blobId !== track.blobId || source.sizeBytes !== track.sizeBytes || source.sha256 !== track.sha256) return false;
      return session.sourceState === "deleted" || (source.ordinal === track.ordinal && source.originalName === track.originalName && source.mediaType === track.mediaType);
    });
  }

  catalogWithSessions(catalog, sessions) {
    const ids = new Set(sessions.map((session) => session.id));
    const entries = catalog.entries.filter((entry) => !ids.has(entry.id));
    entries.push(...sessions.map(catalogEntry));
    entries.sort((left, right) => left.id.localeCompare(right.id));
    return { schemaVersion: SCHEMA_VERSION, revision: catalog.revision + 1, updatedAt: nowIso(this.clock), entries };
  }

  async continueSpeakerProject(sessionId, body) {
    assertExactKeys(body, ["schemaVersion", "expectedSourceSessionRevision", "expectedTargetSessionRevision", "sourceDraftRevision", "sourceOutputId", "targetSessionId", "idempotencyKey"], "Speaker project continuation");
    if (body.schemaVersion !== 1) throw new ValidationError("Unsupported Speaker project continuation schema");
    assertInteger(body.expectedSourceSessionRevision, 1, Number.MAX_SAFE_INTEGER, "expectedSourceSessionRevision");
    assertInteger(body.expectedTargetSessionRevision, 1, Number.MAX_SAFE_INTEGER, "expectedTargetSessionRevision");
    if ((body.sourceDraftRevision === null) === (body.sourceOutputId === null)) throw new ValidationError("Exactly one continuation source intent is required");
    if (body.sourceDraftRevision !== null) assertInteger(body.sourceDraftRevision, 1, Number.MAX_SAFE_INTEGER, "sourceDraftRevision");
    if (body.sourceOutputId !== null) assertUuid(body.sourceOutputId, "sourceOutputId");
    const targetSessionId = assertUuid(body.targetSessionId, "targetSessionId");
    if (targetSessionId === sessionId) throw new ValidationError("Continuation target must be a different Source Session");
    const idempotencyHash = hashIdempotencyKey(body.idempotencyKey);
    const immutableRequest = { sessionId, expectedSourceSessionRevision: body.expectedSourceSessionRevision,
      expectedTargetSessionRevision: body.expectedTargetSessionRevision, sourceDraftRevision: body.sourceDraftRevision,
      sourceOutputId: body.sourceOutputId, targetSessionId };
    const fingerprint = requestFingerprint(immutableRequest);
    const transactionId = uuidFromIdempotencyKey(`speaker-project-continuation:${sessionId}:${body.idempotencyKey}`);
    const receiptPath = transactionPath("project-continuation", transactionId);
    let head = await this.repository.getHead();
    const existing = await this.repository.readJson(receiptPath, head);
    if (existing) {
      let receipt;
      try { receipt = validateTransaction(existing.data); } catch { throw conflict("Speaker project continuation receipt is invalid"); }
      if (receipt.kind !== "speaker_project_continuation" || receipt.idempotencyHash !== idempotencyHash || receipt.requestFingerprint !== fingerprint) {
        throw conflict("Idempotency project continuation request mismatch");
      }
      const sourceStored = await this.repository.readJson(sessionPath(sessionId), head);
      const targetStored = await this.repository.readJson(sessionPath(targetSessionId), head);
      const targetState = await this.readSpeakerProjectState(targetSessionId, receipt.targetDraftRevision, head);
      if (!sourceStored || !targetStored || targetState.stateFingerprint !== receipt.targetStateFingerprint) throw conflict("Idempotent project continuation is incomplete");
      const source = validateSourceSession(sourceStored.data); const target = validateSourceSession(targetStored.data);
      if (source.relations.supersededBySessionId !== target.id || target.relations.supersedesSessionId !== source.id) {
        throw conflict("Idempotent project continuation relations are incomplete");
      }
      return { sourceSession: publicSession(source), targetSession: publicSession(target), state: targetState, idempotent: true };
    }
    const sourceStored = await this.repository.readJson(sessionPath(sessionId), head);
    const targetStored = await this.repository.readJson(sessionPath(targetSessionId), head);
    if (!sourceStored || !targetStored || sourceStored.data?.kind === "deletion_tombstone" || targetStored.data?.kind === "deletion_tombstone") throw notFound();
    const source = validateSourceSession(sourceStored.data); const target = validateSourceSession(targetStored.data);
    if (source.revision !== body.expectedSourceSessionRevision || target.revision !== body.expectedTargetSessionRevision) throw conflict("Source Session changed before project continuation");
    if (target.lifecycle.state !== "incoming" || target.sourceState !== "available") throw conflict("Replacement Source Session is not editable");
    if (source.relations.supersededBySessionId !== null && source.relations.supersededBySessionId !== target.id) throw conflict("Source Session already has another replacement");
    if (target.relations.supersedesSessionId !== null && target.relations.supersedesSessionId !== source.id) throw conflict("Replacement Source Session supersedes another recording");
    if (target.workflows.speaker.currentDraft !== null || target.workflows.speaker.outputs.length || target.workflows.speaker.deletedVersions.length) {
      throw conflict("Replacement Source Session already contains a Speaker project");
    }
    const targetStatePath = projectStatePath(target.id, 1);
    if (await this.repository.readJson(targetStatePath, head)) throw conflict("Replacement Source Session already contains an immutable Speaker project state");
    const origin = await this.continuationSource(source, body, head);
    if (!this.projectSourcesBelongToSession(origin.sources, source)) {
      throw conflict("Speaker project state does not belong to the source Zoom recording");
    }
    const targetByOrdinal = new Map(target.sourceTracks.map((track) => [track.ordinal, track]));
    if (origin.sources.length !== target.sourceTracks.length || origin.sources.some((item) => {
      const next = targetByOrdinal.get(item.ordinal);
      return !next || item.sizeBytes !== next.sizeBytes || item.sha256 !== next.sha256;
    })) throw conflict("Replacement Source Session does not contain the exact source set");
    const targetIds = origin.sources.map((item) => targetByOrdinal.get(item.ordinal).trackId);
    const payload = this.remapSpeakerPayload(origin.payload, origin.sources.map((item) => item.trackId), targetIds);
    const timestamp = nowIso(this.clock);
    const targetNext = structuredClone(target); const sourceNext = structuredClone(source);
    targetNext.relations.supersedesSessionId = source.id;
    sourceNext.relations.supersededBySessionId = target.id;
    targetNext.workflows.speaker.currentDraft = { path: draftPath(target.id, "speaker"), revision: 1 };
    targetNext.workflows.speaker.status = "in_progress";
    targetNext.revision++; targetNext.updatedAt = timestamp;
    sourceNext.revision++; sourceNext.updatedAt = timestamp;
    const draft = validateDraft({ schemaVersion: 1, sessionId: target.id, workflow: "speaker", draftRevision: 1,
      sourceSessionRevision: targetNext.revision, savedAt: timestamp, payloadSchema: "speaker/v1", payload });
    const state = this.createSpeakerProjectState(target, 1, targetNext.revision, timestamp, payload, this.projectSources(target, payload.trackIds));
    const receipt = validateTransaction({ schemaVersion: 1, kind: "speaker_project_continuation", transactionId,
      idempotencyHash, requestFingerprint: fingerprint, revision: 1, state: "complete", sessionId: source.id, workflow: "speaker",
      sourceSessionId: source.id, sourceDraftRevision: body.sourceDraftRevision, sourceOutputId: body.sourceOutputId,
      targetSessionId: target.id, targetDraftRevision: 1, targetStateFingerprint: state.stateFingerprint,
      createdAt: timestamp, updatedAt: timestamp });
    const catalogStored = await this.repository.readJson("catalog.json", head);
    const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
    const nextCatalog = this.catalogWithSessions(catalog, [sourceNext, targetNext]);
    try {
      await this.repository.commitJson(head, {
        [sessionPath(source.id)]: sourceNext,
        [sessionPath(target.id)]: targetNext,
        "catalog.json": nextCatalog,
        [draftPath(target.id, "speaker")]: draft,
        [targetStatePath]: state,
        [receiptPath]: receipt
      }, `Continue Speaker project ${source.id} in ${target.id}`);
    } catch (error) {
      if (error?.status === 409) return this.continueSpeakerProject(sessionId, body);
      throw error;
    }
    return { sourceSession: publicSession(sourceNext), targetSession: publicSession(targetNext), state, idempotent: false };
  }

  async saveDraft(sessionId, workflow, body) {
    assertExactKeys(body, ["schemaVersion", "expectedDraftRevision", "expectedSourceSessionRevision", "payloadSchema", "payload", "idempotencyKey"], "draft save");
    if (body.schemaVersion !== SCHEMA_VERSION) throw new ValidationError("Unsupported draft schema");
    const idempotencyHash = hashIdempotencyKey(body.idempotencyKey);
    const path = draftPath(sessionId, workflow);
    if (workflow === "speaker") {
      if (body.payloadSchema !== "speaker/v1") throw new ValidationError("Speaker draft schema is invalid");
      const normalizedPayload = validateSpeakerDraftPayload(body.payload);
      const request = {
        sessionId: assertUuid(sessionId, "sessionId"), workflow: "speaker", expectedDraftRevision: body.expectedDraftRevision,
        expectedSourceSessionRevision: body.expectedSourceSessionRevision, payloadSchema: body.payloadSchema, payload: normalizedPayload
      };
      const requestHash = requestFingerprint(request);
      const transactionId = uuidFromIdempotencyKey(`speaker-project-save:${sessionId}:${body.idempotencyKey}`);
      const receiptPath = transactionPath("project-save", transactionId);
      let replayHead = await this.repository.getHead();
      const existingReceipt = await this.repository.readJson(receiptPath, replayHead);
      if (existingReceipt) {
        let receipt;
        try { receipt = validateTransaction(existingReceipt.data); } catch { throw conflict("Speaker project save receipt is invalid"); }
        if (receipt.kind !== "speaker_project_save" || receipt.idempotencyHash !== idempotencyHash || receipt.requestFingerprint !== requestHash) {
          throw conflict("Idempotency project save request mismatch");
        }
        const storedSession = await this.repository.readJson(sessionPath(sessionId), replayHead);
        if (!storedSession) throw conflict("Idempotent project save is incomplete");
        const replaySession = validateSourceSession(storedSession.data);
        const replayState = await this.readSpeakerProjectState(sessionId, receipt.savedDraftRevision, replayHead);
        if (replayState.stateFingerprint !== receipt.stateFingerprint ||
            replaySession.workflows.speaker.currentDraft?.revision < receipt.savedDraftRevision) throw conflict("Idempotent project save lineage mismatch");
        const replayDraft = validateDraft({
          schemaVersion: 1, sessionId, workflow: "speaker", draftRevision: replayState.draftRevision,
          sourceSessionRevision: replayState.sourceSessionRevision, savedAt: replayState.savedAt,
          payloadSchema: replayState.payloadSchema, payload: replayState.payload
        });
        return { draft: replayDraft, session: publicSession(replaySession), state: replayState, idempotent: true };
      }
    }
    const { head, session } = await this.sessionSnapshot(sessionId);
    if (session.revision !== body.expectedSourceSessionRevision) throw conflict("Source Session changed; reload before saving draft");
    if (workflow === "speaker" && (session.lifecycle.state !== "incoming" || session.sourceState !== "available")) {
      throw conflict("Restore an available Source Session before saving a Speaker draft");
    }
    const existing = await this.repository.readJson(path, head);
    const currentRevision = existing ? validateDraft(existing.data).draftRevision : 0;
    if (body.expectedDraftRevision !== currentRevision) throw conflict("Draft changed; reload before saving");
    if (typeof body.payloadSchema !== "string" || body.payloadSchema.length > 100) throw new ValidationError("payloadSchema is invalid");
    if (workflow === "announcement") {
      if (body.payloadSchema !== "announcement/v1") throw new ValidationError("Announcement draft schema is invalid");
      body = { ...body, payload: validateAnnouncementDraftPayload(body.payload) };
    } else {
      if (body.payloadSchema !== "speaker/v1") throw new ValidationError("Speaker draft schema is invalid");
      body = { ...body, payload: validateSpeakerDraftPayload(body.payload, session.sourceTracks.map((track) => track.trackId)) };
    }
    const draft = validateDraft({
      schemaVersion: SCHEMA_VERSION, sessionId, workflow, draftRevision: currentRevision + 1,
      sourceSessionRevision: session.revision + 1, savedAt: nowIso(this.clock), payloadSchema: body.payloadSchema,
      payload: structuredClone(body.payload)
    });
    const catalogStored = await this.repository.readJson("catalog.json", head);
    const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
    const next = structuredClone(session);
    next.workflows[workflow].currentDraft = { path, revision: draft.draftRevision };
    if (!next.workflows[workflow].outputs.length) next.workflows[workflow].status = "in_progress";
    next.revision++;
    next.updatedAt = nowIso(this.clock);
    const extraFiles = { [path]: draft };
    let projectState = null;
    if (workflow === "speaker") {
      const statePath = projectStatePath(sessionId, draft.draftRevision);
      if (await this.repository.readJson(statePath, head)) throw conflict("Immutable Speaker project state revision already exists");
      projectState = this.createSpeakerProjectState(session, draft.draftRevision, next.revision, draft.savedAt, body.payload);
      const transactionId = uuidFromIdempotencyKey(`speaker-project-save:${sessionId}:${body.idempotencyKey}`);
      const requestHash = requestFingerprint({ sessionId, workflow, expectedDraftRevision: body.expectedDraftRevision,
        expectedSourceSessionRevision: body.expectedSourceSessionRevision, payloadSchema: body.payloadSchema, payload: body.payload });
      extraFiles[statePath] = projectState;
      extraFiles[transactionPath("project-save", transactionId)] = validateTransaction({
        schemaVersion: 1, kind: "speaker_project_save", transactionId, idempotencyHash, requestFingerprint: requestHash,
        revision: 1, state: "complete", sessionId, workflow: "speaker",
        expectedSourceSessionRevision: body.expectedSourceSessionRevision, expectedDraftRevision: body.expectedDraftRevision,
        savedSourceSessionRevision: next.revision, savedDraftRevision: draft.draftRevision,
        stateFingerprint: projectState.stateFingerprint, createdAt: draft.savedAt, updatedAt: draft.savedAt
      });
    }
    let committed;
    try { committed = await this.commitSession(head, next, catalog, `Save ${workflow} draft ${sessionId}`, extraFiles); }
    catch (error) {
      if (projectState && error?.status === 409) return this.saveDraft(sessionId, workflow, body);
      throw error;
    }
    return { draft, session: committed, ...(projectState ? { state: projectState } : {}) };
  }

  async dependencyPreview(sessionId) {
    const { head, session } = await this.sessionSnapshot(sessionId);
    const drafts = [];
    for (const workflow of WORKFLOWS) if (await this.repository.readJson(draftPath(sessionId, workflow), head)) drafts.push(workflow);
    const pendingPublications = await this.activePublications(sessionId, head);
    const pendingAnnouncementPublications = pendingPublications.filter((job) => job.workflow === "announcement").length;
    const pendingSpeakerSaves = pendingPublications.filter((job) => job.workflow === "speaker").length;
    let speakerProjectStates = 0;
    for (const item of await this.repository.listJson("project-states/", head)) {
      if (!item.path.startsWith(`project-states/${sessionId}/speaker/`)) continue;
      if (item.invalid) throw conflict("Speaker project history contains an invalid state");
      try { validateProjectState(item.data); } catch { throw conflict("Speaker project history contains an invalid state"); }
      speakerProjectStates++;
    }
    return {
      sessionId, revision: session.revision, sourceTracks: session.sourceTracks.length,
      announcementVersions: session.workflows.announcement.outputs.length,
      speakerVersions: session.workflows.speaker.outputs.length,
      drafts: drafts.length, draftWorkflows: drafts, speakerProjectStates, pendingAnnouncementPublications, pendingSpeakerSaves
    };
  }

  selectDeleteAssets(session, action) {
    if (action.kind === "output-version") {
      if (!WORKFLOWS.includes(action.workflow)) throw new ValidationError("Unknown workflow");
      const output = session.workflows[action.workflow].outputs.find((item) => item.version === action.version);
      if (!output) throw notFound("Output version not found");
      return output.parts.map((part) => part.assetId);
    }
    if (action.kind === "output-series") {
      if (!WORKFLOWS.includes(action.workflow)) throw new ValidationError("Unknown workflow");
      return session.workflows[action.workflow].outputs.flatMap((output) => output.parts.map((part) => part.assetId));
    }
    if (action.kind === "sources") return session.sourceTracks.flatMap((track) => track.parts.map((part) => part.assetId));
    if (action.kind === "purge") return [];
    throw new ValidationError("Unknown deletion level");
  }

  async beginDelete(sessionId, body, action) {
    assertExactKeys(body, ["expectedRevision", "idempotencyKey", "confirmation"], "delete request");
    const idempotencyHash = hashIdempotencyKey(body.idempotencyKey);
    const transactionId = uuidFromIdempotencyKey(`delete:${sessionId}:${body.idempotencyKey}`);
    const path = transactionPath("delete", transactionId);
    let { head, session } = await this.sessionSnapshot(sessionId);
    const existing = await this.repository.readJson(path, head);
    if (existing) {
      if (existing.data?.kind !== "pending_delete" || existing.data.idempotencyHash !== idempotencyHash ||
          existing.data.sessionId !== sessionId || !sameAction(existing.data.action, action)) {
        throw conflict("Idempotency transaction mismatch");
      }
      return this.executeDelete(existing.data);
    }
    if (session.revision !== body.expectedRevision) throw conflict();
    if ((await this.activePublications(sessionId, head)).length) {
      throw conflict("Finish or discard pending result saves before deletion");
    }
    if (action.kind === "sources" && body.confirmation !== "Удалить исходники, сохранить результаты") throw new ValidationError("Exact source deletion confirmation is required");
    if (action.kind === "purge" && body.confirmation !== sessionId) throw new ValidationError("Source Session ID confirmation is required");
    const timestamp = nowIso(this.clock);
    const transaction = {
      schemaVersion: SCHEMA_VERSION, kind: "pending_delete", transactionId, idempotencyHash, revision: 1, state: "pending_delete",
      sessionId, expectedRevision: session.revision, releaseId: session.storage.releaseId, releaseTag: session.storage.tag,
      action, assetIds: this.selectDeleteAssets(session, action), deletedAssetIds: [], createdAt: timestamp, updatedAt: timestamp
    };
    await this.repository.commitJson(head, { [path]: transaction }, `Begin deletion ${transactionId}`);
    return this.executeDelete(transaction);
  }

  async executeDelete(input) {
    let transaction = validateTransaction(input);
    const path = transactionPath("delete", transaction.transactionId);
    if (transaction.state === "complete") return { completed: true, transactionId: transaction.transactionId };
    for (const assetId of transaction.assetIds) {
      if (transaction.deletedAssetIds.includes(assetId)) continue;
      await this.repository.deleteAsset(assetId);
      const head = await this.repository.getHead();
      transaction.deletedAssetIds.push(assetId);
      transaction.revision++;
      transaction.updatedAt = nowIso(this.clock);
      await this.repository.commitJson(head, { [path]: transaction }, `Resume deletion ${transaction.transactionId}`);
    }
    const { head, session } = await this.sessionSnapshot(transaction.sessionId);
    if (session.revision !== transaction.expectedRevision) throw conflict("Session changed while deletion was pending");
    const catalogStored = await this.repository.readJson("catalog.json", head);
    const catalog = catalogStored ? validateCatalog(catalogStored.data) : emptyCatalog();
    if (transaction.action.kind === "purge") {
      await this.repository.deleteRelease(transaction.releaseId);
      await this.repository.deleteTag(transaction.releaseTag);
      const tombstone = validateTombstone({
        schemaVersion: SCHEMA_VERSION, kind: "deletion_tombstone", id: session.id, deletedAt: nowIso(this.clock),
        lastRevision: session.revision, releaseTag: session.storage.tag,
        nextVersions: { announcement: session.workflows.announcement.nextVersion, speaker: session.workflows.speaker.nextVersion }
      });
      const entries = catalog.entries.filter((entry) => entry.id !== session.id);
      const nextCatalog = { schemaVersion: SCHEMA_VERSION, revision: catalog.revision + 1, updatedAt: nowIso(this.clock), entries };
      transaction = { ...transaction, state: "complete", revision: transaction.revision + 1, updatedAt: nowIso(this.clock) };
      const files = { [sessionPath(session.id)]: tombstone, "catalog.json": nextCatalog, [path]: transaction };
      for (const workflow of WORKFLOWS) {
        const draft = draftPath(session.id, workflow);
        if (await this.repository.readJson(draft, head)) files[draft] = null;
      }
      for (const recipe of await this.repository.listJson("recipes/", head)) {
        if (recipe.path.startsWith(`recipes/${session.id}/`)) files[recipe.path] = null;
      }
      for (const state of await this.repository.listJson("project-states/", head)) {
        if (state.path.startsWith(`project-states/${session.id}/`)) files[state.path] = null;
      }
      await this.repository.commitJson(head, files, `Purge audio session ${session.id}`);
      return { completed: true, transactionId: transaction.transactionId, tombstone };
    }
    const next = structuredClone(session);
    const extraFiles = { [path]: transaction };
    if (transaction.action.kind === "output-version") {
      const workflow = next.workflows[transaction.action.workflow];
      const removed = workflow.outputs.find((output) => output.version === transaction.action.version);
      workflow.outputs = workflow.outputs.filter((output) => output.version !== transaction.action.version);
      workflow.deletedVersions.push(transaction.action.version);
      workflow.deletedVersions.sort((a, b) => a - b);
      if (!workflow.outputs.length) workflow.status = workflow.currentDraft ? "in_progress" : "new";
      if (removed) extraFiles[recipePath(session.id, removed.outputId, transaction.action.workflow)] = null;
    } else if (transaction.action.kind === "output-series") {
      const workflow = next.workflows[transaction.action.workflow];
      for (const output of workflow.outputs) extraFiles[recipePath(session.id, output.outputId, transaction.action.workflow)] = null;
      workflow.deletedVersions.push(...workflow.outputs.map((output) => output.version));
      workflow.deletedVersions = [...new Set(workflow.deletedVersions)].sort((a, b) => a - b);
      workflow.outputs = [];
      workflow.status = workflow.currentDraft ? "in_progress" : "new";
    } else if (transaction.action.kind === "sources") {
      next.deletedSources = {
        deletedAt: nowIso(this.clock),
        tracks: next.sourceTracks.map(({ trackId, blobId, sizeBytes, sha256 }) => ({ trackId, blobId, sizeBytes, sha256 }))
      };
      next.sourceTracks = [];
      next.sourceState = "deleted";
    }
    next.revision++;
    next.updatedAt = nowIso(this.clock);
    transaction = { ...transaction, state: "complete", revision: transaction.revision + 1, updatedAt: nowIso(this.clock) };
    extraFiles[path] = transaction;
    const result = await this.commitSession(head, next, catalog, `Complete deletion ${transaction.transactionId}`, extraFiles);
    return { completed: true, transactionId: transaction.transactionId, session: result };
  }

  deleteOutputVersion(sessionId, workflow, version, body) {
    assertInteger(version, 1, Number.MAX_SAFE_INTEGER, "version");
    return this.beginDelete(sessionId, body, { kind: "output-version", workflow, version });
  }

  deleteOutputSeries(sessionId, workflow, body) {
    return this.beginDelete(sessionId, body, { kind: "output-series", workflow });
  }

  deleteSources(sessionId, body) {
    return this.beginDelete(sessionId, body, { kind: "sources" });
  }

  purgeSession(sessionId, body) {
    return this.beginDelete(sessionId, body, { kind: "purge" });
  }

  async listAttention(expectedHead = null) {
    const head = expectedHead || await this.repository.getHead();
    if (this.attentionSnapshot?.head === head) return structuredClone(this.attentionSnapshot.result);
    if (this.attentionReads.has(head)) return structuredClone(await this.attentionReads.get(head));
    const pending = (async () => {
      const transactions = await this.transactionAttention(head, true);
      if (await this.repository.getHead() !== head) throw conflict('Attention snapshot changed; reload');
      const result = { snapshot: head, transactions };
      if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) throw new Error('Attention read budget exceeded');
      this.attentionSnapshot = { head, result };
      return result;
    })();
    this.attentionReads.set(head, pending);
    try { return structuredClone(await pending); } finally { this.attentionReads.delete(head); }
  }

  async transactionAttention(head, strict = false) {
    const transactions = [];
    for (const item of await this.repository.listJson("transactions/", head)) {
      if (item.invalid) { if (strict) throw new Error('Invalid attention transaction'); continue; }
      try {
        const transaction = validateTransaction(item.data);
        if (!["finalized", "complete", "discarded"].includes(transaction.state)) {
          const totalParts = transaction.kind === "ingestion" ?
            transaction.plan.tracks.reduce((sum, track) => sum + track.parts.length, 0) :
            transaction.kind === "publication" ? transaction.plan.parts.length : null;
          const uploadedParts = ["ingestion", "publication"].includes(transaction.kind) ? transaction.uploadedParts.length : null;
          const mayFinalize = transaction.state !== "discarding";
          transactions.push({
            transactionId: transaction.transactionId, kind: transaction.kind, state: transaction.state,
            sessionId: transaction.sessionId, updatedAt: transaction.updatedAt,
            uploadedParts, totalParts,
            canFinalize: ["ingestion", "publication"].includes(transaction.kind) ? mayFinalize && uploadedParts === totalParts : null,
            requiresOriginalFiles: transaction.kind === "ingestion" ? mayFinalize && uploadedParts !== totalParts : false,
            requiresLocalResult: transaction.kind === "publication" ? mayFinalize && uploadedParts !== totalParts : false,
            reservedVersion: transaction.kind === "publication" ? transaction.reservedVersion : null,
            workflow: transaction.kind === "publication" ? transaction.workflow : null,
            candidateFingerprint: transaction.kind === "publication" && transaction.workflow === "speaker" ? transaction.plan.recipe.candidateFingerprint : null,
            sizeBytes: transaction.kind === "publication" ? transaction.plan.sizeBytes : null,
            sha256: transaction.kind === "publication" ? transaction.plan.sha256 : null,
            uploadedPartNumbers: transaction.kind === "publication" ? transaction.uploadedParts.map((part) => part.partNumber).sort((a, b) => a - b) : null,
            failure: transaction.kind === "publication" ? structuredClone(transaction.failure) : null
          });
        }
      } catch (error) { if (strict) throw new Error('Attention cannot be confirmed', { cause: error }); }
    }
    return transactions;
  }

  async listIncomplete() {
    const head = await this.repository.getHead();
    const transactions = await this.transactionAttention(head);
    const manifests = new Set((await this.repository.listJson("sessions/", head)).filter((item) => !item.invalid && item.data.kind !== "deletion_tombstone").map((item) => item.data.storage?.tag));
    const releases = await this.repository.listReleases();
    const orphans = releases.filter((release) => release.tag_name?.startsWith("audio-session-") && !manifests.has(release.tag_name))
      .map((release) => ({ releaseId: release.id, tag: release.tag_name, draft: Boolean(release.draft) }));
    return { transactions, orphans };
  }

  async recoverIncomplete(transactionId, action) {
    if (!["resume", "retry", "discard"].includes(action)) throw new ValidationError("Unknown recovery action");
    const publication = await this.repository.readJson(publicationPath(transactionId), await this.repository.getHead());
    if (publication && validateTransaction(publication.data).state !== "finalized") {
      const transaction = validateTransaction(publication.data);
      if (action === "discard") return this.cancelPublication(transactionId, { idempotencyKey: `maintenance-discard:${transactionId}` }, true, transaction.workflow);
      if (transaction.state === "discarded") throw conflict("Publication job was discarded");
      if (transaction.state === "discarding") throw conflict("Publication discard must be resumed or completed before any save recovery");
      if (transaction.uploadedParts.length !== transaction.plan.parts.length) {
        throw conflict("Local processor result is required to continue this incomplete publication safely");
      }
      return this.finalizePublication(transactionId, transaction.workflow);
    }
    const ingest = await this.repository.readJson(transactionPath("ingest", transactionId), await this.repository.getHead());
    if (ingest && validateTransaction(ingest.data).state === 'finalized' && ingest.data.origin === 'zoom_cloud' && action !== 'discard') {
      return this.finalizeIngestion(transactionId, ACCEPTED_ZOOM_RECOVERY);
    }
    if (ingest && validateTransaction(ingest.data).state !== "finalized") {
      const transaction = validateTransaction(ingest.data);
      if (action === "discard") {
        let { head, path, transaction: current } = await this.ingestionSnapshot(transactionId);
        if (current.state === 'discarded') return { discarded: true, transactionId };
        await this.assertZoomIngestion(current, head, ACCEPTED_ZOOM_RECOVERY);
        // Staging claims finalization. Discard and finalize cannot both own the Release.
        if (!['uploading', 'discarding'].includes(current.state)) throw conflict('Finish finalization before attempting discard');
        if (current.state === 'uploading') {
          current = { ...current, state: 'discarding', revision: current.revision + 1, updatedAt: nowIso(this.clock) };
          await this.repository.commitJson(head, { [path]: current }, `Claim ingestion discard ${transactionId}`);
        }
        await this.repository.deleteRelease(current.releaseId);
        await this.repository.deleteTag(current.releaseTag);
        ({ head, transaction: current } = await this.ingestionSnapshot(transactionId));
        if (current.state !== 'discarding') throw conflict('Discard does not own ingestion');
        const discarded = { ...current, state: "discarded", revision: current.revision + 1, updatedAt: nowIso(this.clock) };
        const extras = {};
        if (current.zoomImportId) {
          const record = validateImport((await this.repository.readJson(importPath(current.zoomImportId), head)).data);
          extras[importPath(record.id)] = { ...record, state: 'discarded', revision: record.revision + 1 };
        }
        await this.repository.commitJson(head, { [path]: discarded, ...extras }, `Discard ingestion ${transactionId}`);
        return { discarded: true, transactionId };
      }
      if (transaction.state === 'discarding') throw conflict('Ingestion discard must be completed before any save recovery');
      const requiredCount = transaction.plan.tracks.reduce((sum, track) => sum + track.parts.length, 0);
      if (transaction.uploadedParts.length !== requiredCount) {
        throw conflict("Original files are required to continue this incomplete ingestion safely");
      }
      return this.finalizeIngestion(transactionId, ACCEPTED_ZOOM_RECOVERY);
    }
    const pending = await this.repository.readJson(transactionPath("delete", transactionId), await this.repository.getHead());
    if (pending && pending.data.kind === "pending_delete") {
      const transaction = validateTransaction(pending.data);
      if (action === "discard") throw new ValidationError("Pending permanent deletion cannot be discarded after assets may have been removed");
      return this.executeDelete(transaction);
    }
    throw notFound("Recoverable transaction not found");
  }

  async rebuildCatalog() {
    const head = await this.repository.getHead();
    const stored = await this.repository.readJson("catalog.json", head);
    const previous = stored ? validateCatalog(stored.data) : emptyCatalog();
    const manifests = await this.repository.listJson("sessions/", head);
    const sessions = [];
    const invalid = [];
    for (const item of manifests) {
      if (item.invalid) { invalid.push(item.path); continue; }
      if (item.data.kind === "deletion_tombstone") {
        try { validateTombstone(item.data); } catch { invalid.push(item.path); }
        continue;
      }
      try { sessions.push(validateSourceSession(item.data)); } catch { invalid.push(item.path); }
    }
    const catalog = {
      schemaVersion: SCHEMA_VERSION, revision: previous.revision + 1, updatedAt: nowIso(this.clock),
      entries: sessions.map(catalogEntry).sort((left, right) => left.id.localeCompare(right.id))
    };
    await this.repository.commitJson(head, { "catalog.json": catalog }, "Rebuild audio session catalog");
    const recovery = await this.listIncomplete();
    return { catalog, invalidManifests: invalid, orphans: recovery.orphans };
  }
}
