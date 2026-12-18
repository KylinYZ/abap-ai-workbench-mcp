import { performance } from 'perf_hooks';
import { cacheableReadRequest, isRequestCancelled, type InactiveObjectRecord, type SyntaxCheckResult } from '../adt/index.js';
import { sourceCache } from '../lib/sourceCache.js';
import { readPair } from '../lib/readOperations.js';
import { summarizeActivation } from './ActivationDiagnostics.js';
import { AbapObjectResolver } from './AbapObjectResolver.js';
import type { AuditEvent } from './AuditLogger.js';
import { ChangePlanStore } from './ChangePlanStore.js';
import { SafeAbapError, errorMessage } from './errors.js';
import { readSourceFile, replaceSource, validateSourceInput } from './AbapSourceInput.js';
import { pageSourceDiff, type DiffPage, type DiffPageInput } from './SourceDiff.js';
import { SafetyPolicy } from './SafetyPolicy.js';
import {
  validateExistingTransport,
  assertTransportEvidenceUnchanged,
  verifyExistingTransportRegistration,
  type ExistingTransportEvidence
} from './ExistingTransportValidation.js';
import {
  compareFunctionModuleSources,
  compareSources,
  createUnifiedDiff,
  sourceHash, splitSourceLines
} from './sourceTools.js';
import type {
  ChangePlan,
  ChangePlanView,
  ConfirmationMode,
  ResolvedAbapObject,
  SafeAdtClient,
  SourceWriteEvidence,
  SupportedObjectType
} from './types.js';

const WRITE_READBACK_TIMEOUT_MS = 5_000;

export interface AuditSink {
  append(event: AuditEvent): Promise<void>;
}

export interface InspectSourcePage {
  startLine?: number;
  maxLines?: number;
  classInclude?: string;
  summary?: boolean;
  ifSourceHash?: string;
}

export interface PreviewChangeInput {
  objectType: SupportedObjectType | string;
  objectName: string;
  newSource?: string;
  newSourcePath?: string;
  replacement?: {
    baselineHash: string;
    oldText: string;
    newText: string;
  };
  transportRequest: string;
  /** 可选：CLASS include 粒度目标（definitions/implementations/macros/testclasses）。 */
  classInclude?: string;
  /** 部署接线注入的进程内源码根目录，工具调用方无法提供。 */
}

export interface ApplyChangeInput {
  changePlanId: string;
  confirmedByUser: boolean;
  confirmationMode: ConfirmationMode;
}

export class AbapChangeWorkflow {
  constructor(
    private readonly client: SafeAdtClient,
    private readonly resolver: AbapObjectResolver,
    private readonly policy: SafetyPolicy,
    private readonly plans: ChangePlanStore,
    private readonly audit: AuditSink,
    private readonly readClient: SafeAdtClient = client,
    private readonly readResolver: AbapObjectResolver = resolver,
    private readonly releaseResolver?: () => Promise<number | undefined>
  ) {}

  async inspect(
    objectType: string,
    objectName: string,
    page: InspectSourcePage = {}
  ): Promise<Record<string, unknown>> {
    this.policy.assertReadAllowed(objectName);
    const startLine = inspectPageValue(page.startLine, 'startLine', 10_000_000) ?? 1;
    const maxLines = inspectPageValue(page.maxLines, 'maxLines', 1_000);
    const hasPaging = page.startLine !== undefined || page.maxLines !== undefined;
    if (page.summary !== undefined && typeof page.summary !== 'boolean') {
      throw new SafeAbapError('VALIDATION_FAILED', 'inspect', 'summary must be a boolean.');
    }
    if (page.summary && hasPaging) {
      throw new SafeAbapError('VALIDATION_FAILED', 'inspect', 'summary=true cannot be combined with startLine or maxLines.');
    }
    const expectedHash = inspectSourceHash(page.ifSourceHash);
    const requireFreshSource = page.summary === true || expectedHash !== undefined;
    const object = await this.readResolver.resolve(objectType, objectName, page.classInclude);
    let fullSource = hasPaging && !requireFreshSource ? sourceCache.get(object.sourceUrl) : undefined;
    if (fullSource === undefined) {
      const cacheGeneration = sourceCache.generation;
      fullSource = requireFreshSource
        ? await cacheableReadRequest.run(false, () => this.readClient.getObjectSource(object.sourceUrl))
        : await this.readClient.getObjectSource(object.sourceUrl);
      sourceCache.set(object.sourceUrl, fullSource, cacheGeneration);
    }
    const lines = splitSourceLines(fullSource);
    const totalLines = lines.length;
    if (startLine > totalLines) {
      throw new SafeAbapError(
        'VALIDATION_FAILED',
        'inspect',
        `startLine ${startLine} exceeds the ${totalLines}-line source.`
      );
    }

    const hash = sourceHash(fullSource);
    const unchanged = expectedHash === hash;
    const result = {
      status: 'success',
      object,
      sourceHash: hash,
      totalLines,
      ...(expectedHash !== undefined ? { unchanged } : {})
    };
    if (page.summary || unchanged) {
      return { ...result, ...(page.summary ? { summary: true } : {}), sizeBytes: Buffer.byteLength(fullSource, 'utf8') };
    }
    if (!hasPaging) {
      return { ...result, source: fullSource };
    }

    const startIndex = startLine - 1;
    const endIndex = maxLines === undefined
      ? totalLines
      : Math.min(totalLines, startIndex + maxLines);
    const selectedLines = lines.slice(startIndex, endIndex);
    return {
      ...result,
      // Preserve original line terminators so consecutive pages reconstruct exact source bytes.
      source: selectedLines.join(''),
      startLine,
      returnedLines: selectedLines.length,
      hasMore: endIndex < totalLines
    };
  }

  async preview(input: PreviewChangeInput): Promise<Record<string, unknown>> {
    this.policy.assertMutationAllowed(input.objectName);
    const transportRequest = this.policy.assertTransportFormat(input.transportRequest);
    validateSourceInput(input);

    const object = await this.readResolver.resolve(input.objectType, input.objectName, input.classInclude);
    const [transportValidation, originalSource] = await readPair(
      () => this.validateTransport(object, transportRequest),
      () => this.readClient.getObjectSource(object.sourceUrl),
      this.readClient !== this.client
    );
    const originalHash = sourceHash(originalSource);
    const targetSource = input.newSource !== undefined
      ? input.newSource
      : input.newSourcePath !== undefined
        ? await readSourceFile(input.newSourcePath)
        : replaceSource(originalSource, input.replacement as NonNullable<PreviewChangeInput['replacement']>,
          await this.releaseResolver?.() === 751);
    const targetHash = sourceHash(targetSource);
    if (originalHash === targetHash) {
      throw new SafeAbapError('VERIFY_FAILED', 'preview', 'The proposed source is identical to the current SAP source.');
    }

    // SAP checkrun ignores candidate source for function modules and validates
    // the active version instead. Validate them after the source is written,
    // before Eclipse-compatible activation, so the checked source is the planned one.
    const syntaxMessages = object.objectType === 'FUNCTION_MODULE'
      ? []
      : await this.syntaxCheck(object, targetSource, this.readClient);
    assertSyntaxSuccess(syntaxMessages, 'preview');
    const { diff, summary } = createUnifiedDiff(originalSource, targetSource);
    const plan = this.plans.create({
      systemHost: this.policy.systemHost,
      client: this.policy.client,
      object,
      transportRequest,
      transportValidation,
      originalSource,
      targetSource,
      originalHash,
      targetHash,
      diff,
      diffSummary: summary,
      sourceInput: {
        kind: input.newSource !== undefined ? 'inline-text'
          : input.newSourcePath !== undefined ? 'local-file'
            : 'replacement',
        byteCount: Buffer.byteLength(targetSource, 'utf8'),
        sourceHash: targetHash
      },
      syntaxMessages
    });

    try {
      await this.audit.append(this.auditEvent(plan, 'PREVIEW_CREATED', true));
    } catch (error) {
      this.plans.setStatus(plan.changePlanId, 'FAILED');
      throw error;
    }

    const diffPage = pageSourceDiff(diff);
    return {
      status: 'preview',
      transportValidation,
      plan: this.plans.view(plan.changePlanId),
      confirmationRequired: true,
      chatConfirmationRequired: false,
      diffPage
    };
  }

  async apply(input: ApplyChangeInput): Promise<Record<string, unknown>> {
    if (input.confirmedByUser !== true) {
      throw new SafeAbapError('POLICY_DENIED', 'confirmation', 'Explicit user confirmation is required.');
    }

    const previewedPlan = this.plans.get(String(input.changePlanId || ''));
    this.policy.assertMutationAllowed(previewedPlan.object.objectName);
    const plan = this.plans.beginApply(previewedPlan.changePlanId);
    plan.confirmationMode = input.confirmationMode;
    let lockHandle: string | undefined;
    let lockHeld = false;
    let sourceWritten = false;
    let primaryError: SafeAbapError | undefined;

    try {
      await this.recordStage(plan, 'APPLY_STARTED', true);
      const [transportValidation, currentSource] = await readPair(
        () => this.validateTransport(plan.object, plan.transportRequest),
        () => this.readClient.getObjectSource(plan.object.sourceUrl),
        this.readClient !== this.client
      );
      assertTransportEvidenceUnchanged(plan.transportValidation, transportValidation);

      if (sourceHash(currentSource) !== plan.originalHash) {
        throw new SafeAbapError(
          'SOURCE_DRIFT',
          'source-drift',
          'The SAP source changed after preview. Create a new change plan.'
        );
      }
      await this.recordStage(plan, 'SOURCE_REVALIDATED', true);

      try {
        const lock = await this.client.lock(plan.object.lockUrl, 'MODIFY');
        lockHandle = lock.LOCK_HANDLE;
        lockHeld = true;
      } catch (error) {
        throw new SafeAbapError('LOCK_FAILED', 'lock', `Failed to lock the object: ${errorMessage(error)}`);
      }
      await this.recordStage(plan, 'OBJECT_LOCKED', true);

      const lockedSource = await this.client.getObjectSource(plan.object.sourceUrl);
      if (sourceHash(lockedSource) !== plan.originalHash) {
        throw new SafeAbapError(
          'SOURCE_DRIFT',
          'source-drift',
          'The SAP source changed while acquiring the write lock. Inspect the current source and create a new change plan.'
        );
      }
      await this.recordStage(plan, 'LOCKED_SOURCE_REVALIDATED', true);

      try {
        // The legacy phase name records the write invocation, before HTTP dispatch is known.
        plan.executionPhase = 'WRITE_REQUEST_SENT';
        try {
          await this.client.setObjectSource(
            plan.object.sourceUrl,
            plan.targetSource,
            lockHandle,
            plan.transportRequest
          );
        } finally {
          sourceCache.delete(plan.object.sourceUrl);
        }
        sourceWritten = true;
        plan.executionPhase = undefined;
      } catch (error) {
        plan.executionPhase = 'OUTCOME_UNKNOWN';
        const evidence = await this.readAmbiguousWriteOutcome(plan, isRequestCancelled(error));
        plan.writeEvidence = evidence;
        await this.recordStage(plan, 'WRITE_WORKING_AREA_READBACK', evidence.observedSourceHash !== undefined,
          evidence.sourceMatch, false);
        throw new SafeAbapError('UNKNOWN_OUTCOME', 'write', 'The source write was not acknowledged. Inspect active and inactive SAP source and transport before further writes.');
      }
      await this.recordStage(plan, 'SOURCE_WRITTEN', true);

      const syntaxMessages = await this.syntaxCheck(plan.object, plan.targetSource);
      assertSyntaxSuccess(syntaxMessages, 'post-write-syntax');
      await this.recordStage(plan, 'POST_WRITE_SYNTAX_PASSED', true);

      // ADT activation must run after the stateful MODIFY lock is released.
      try {
        await this.client.unLock(plan.object.lockUrl, lockHandle);
        lockHeld = false;
        plan.unlockSucceeded = true;
      } catch (error) {
        plan.unlockSucceeded = false;
        throw new SafeAbapError('UNLOCK_FAILED', 'unlock', `Failed to unlock before activation: ${errorMessage(error)}`);
      }
      await this.recordStage(plan, 'OBJECT_UNLOCKED', true);

      try {
        await this.activateOrThrow(plan.object);
      } finally {
        await this.recordClassInactiveScope(plan, 'CLASS_INACTIVE_SCOPE');
      }
      await this.recordStage(plan, 'OBJECT_ACTIVATED', true);

      const verifiedSource = await this.client.getObjectSource(plan.object.sourceUrl);
      const sourceComparison = compareObjectSources(plan.object, plan.targetSource, verifiedSource);
      plan.verifiedSourceHash = sourceComparison.actualHash;
      plan.sourceMatchType = sourceComparison.matchType;
      if (!sourceComparison.matches) {
        throw new SafeAbapError(
          'VERIFY_FAILED',
          'verify',
          'The activated SAP source does not match the confirmed plan.',
          {
            targetHash: sourceComparison.expectedHash,
            verifiedSourceHash: sourceComparison.actualHash,
            sourceMatchType: sourceComparison.matchType
          }
        );
      }
      await this.recordStage(plan, 'SOURCE_VERIFIED', true);
      try {
        await verifyExistingTransportRegistration(this.readClient, {
          objectName: plan.object.objectName,
          objectType: plan.object.objectType,
          packageName: plan.object.packageName,
          checkUri: plan.object.sourceUrl,
          exists: true,
          basisRelease: await this.releaseResolver?.()
        }, transportValidation, this.policy.sapUser, this.readClient !== this.client);
      } catch (error) {
        // Source is already written. An unproven CTS outcome must not cause another write.
        plan.executionPhase = 'OUTCOME_UNKNOWN';
        throw error;
      }
      if (transportValidation.channel === 'CURRENT_USER_TASK') {
        plan.transportValidation = { ...transportValidation, registrationReadback: 'CURRENT_USER_TASK_PROVEN' };
        await this.recordStage(plan, 'TRANSPORT_REGISTRATION_PROVEN', true, `Current-user task ${transportValidation.task}`);
      }
      this.plans.setStatus(plan.changePlanId, 'APPLIED');
    } catch (error) {
      primaryError = asSafeError(error);
      plan.primaryError = {
        code: primaryError.code,
        stage: primaryError.stage,
        message: primaryError.message
      };
      await this.recordStage(plan, 'APPLY_FAILED', false, primaryError.message, false);

      if (sourceWritten && plan.executionPhase !== 'OUTCOME_UNKNOWN') {
        plan.rollbackAttempted = true;
        try {
          if (!lockHeld) {
            // Activation or verification happens after unlock, so recovery needs a fresh write lock.
            try {
              const recoveryLock = await this.client.lock(plan.object.lockUrl, 'MODIFY');
              lockHandle = recoveryLock.LOCK_HANDLE;
              lockHeld = true;
            } catch (error) {
              throw new Error(`Failed to acquire a recovery lock: ${errorMessage(error)}`);
            }
            await this.recordStage(plan, 'ROLLBACK_OBJECT_LOCKED', true, undefined, false);
          }

          try {
            await this.client.setObjectSource(
              plan.object.sourceUrl,
              plan.originalSource,
              lockHandle as string,
              plan.transportRequest
            );
          } finally {
            sourceCache.delete(plan.object.sourceUrl);
          }
          await this.recordStage(plan, 'ROLLBACK_SOURCE_RESTORED', true, undefined, false);

          try {
            await this.client.unLock(plan.object.lockUrl, lockHandle as string);
            lockHeld = false;
            plan.unlockSucceeded = true;
          } catch (error) {
            plan.unlockSucceeded = false;
            throw new Error(`Failed to unlock restored source: ${errorMessage(error)}`);
          }
          await this.recordStage(plan, 'ROLLBACK_OBJECT_UNLOCKED', true, undefined, false);

          try {
            await this.activateOrThrow(plan.object);
          } finally {
            await this.recordClassInactiveScope(plan, 'ROLLBACK_CLASS_INACTIVE_SCOPE');
          }
          await this.recordStage(plan, 'ROLLBACK_OBJECT_ACTIVATED', true, undefined, false);

          const restoredSource = await this.client.getObjectSource(plan.object.sourceUrl);
          const rollbackComparison = compareObjectSources(plan.object, plan.originalSource, restoredSource);
          plan.rollbackVerifiedSourceHash = rollbackComparison.actualHash;
          plan.rollbackSourceMatchType = rollbackComparison.matchType;
          if (!rollbackComparison.matches) {
            throw new Error('Restored source hash does not match the original preview source.');
          }
          await this.recordStage(plan, 'ROLLBACK_SOURCE_VERIFIED', true, undefined, false);
          plan.rollbackSucceeded = true;
          this.plans.setStatus(plan.changePlanId, 'ROLLED_BACK');
          await this.recordStage(plan, 'ROLLBACK_SUCCEEDED', true, undefined, false);
        } catch (rollbackError) {
          plan.rollbackSucceeded = false;
          this.plans.setStatus(plan.changePlanId, 'ROLLBACK_FAILED');
          await this.recordStage(plan, 'ROLLBACK_FAILED', false, errorMessage(rollbackError), false);
        }
      } else if (plan.executionPhase === 'OUTCOME_UNKNOWN') {
        this.plans.setStatus(plan.changePlanId, 'OUTCOME_UNKNOWN');
        const stage = primaryError.code === 'TRANSPORT_REGISTRATION_UNKNOWN'
          ? 'TRANSPORT_REGISTRATION_UNKNOWN' : 'WRITE_OUTCOME_UNKNOWN';
        await this.recordStage(plan, stage, false, primaryError.message, false);
      } else {
        this.plans.setStatus(plan.changePlanId, 'FAILED');
      }
    } finally {
      if (lockHeld && lockHandle) {
        try {
          await this.client.unLock(plan.object.lockUrl, lockHandle);
          lockHeld = false;
          plan.unlockSucceeded = true;
          await this.recordStage(plan, 'OBJECT_UNLOCKED', true, undefined, false);
        } catch (unlockError) {
          plan.unlockSucceeded = false;
          await this.recordStage(plan, 'UNLOCK_FAILED', false, errorMessage(unlockError), false);
          if (!primaryError) {
            primaryError = new SafeAbapError(
              'UNLOCK_FAILED',
              'unlock',
              `Source change completed but the object could not be unlocked: ${errorMessage(unlockError)}`
            );
            plan.primaryError = {
              code: primaryError.code,
              stage: primaryError.stage,
              message: primaryError.message
            };
          }
        }
      }
      if (sourceWritten || plan.executionPhase === 'OUTCOME_UNKNOWN') {
        // A concurrent read may have cached the old active source before activation.
        sourceCache.delete(plan.object.sourceUrl);
      }
    }

    await this.audit.append(this.auditEvent(plan, primaryError ? 'APPLY_COMPLETED_WITH_ERROR' : 'APPLY_COMPLETED', !primaryError));
    if (primaryError) {
      throw new SafeAbapError(primaryError.code, primaryError.stage, primaryError.message, {
        ...primaryError.details,
        plan: this.plans.view(plan.changePlanId)
      });
    }

    return {
      status: 'success',
      plan: this.plans.view(plan.changePlanId)
    };
  }

  status(changePlanId: string): ChangePlanView {
    return this.plans.view(changePlanId);
  }

  async diffPage(changePlanId: string, page: DiffPageInput = {}): Promise<DiffPage> {
    const plan = this.plans.get(changePlanId);
    if (!plan.diff) {
      throw new SafeAbapError('PLAN_NOT_EXECUTABLE', 'diff-page', 'The diff payload has been purged after plan completion or expiry. Read plan status and inspect SAP source independently.');
    }
    return pageSourceDiff(plan.diff, page);
  }

  private async readAmbiguousWriteOutcome(plan: ChangePlan, writeCancelled: boolean): Promise<SourceWriteEvidence> {
    const evidence = {
      requestDispatched: 'unknown',
      writeAcknowledged: false,
      readbackAttempted: !writeCancelled,
      readbackVersion: 'workingArea',
      activationVerified: false,
      transportVerified: false
    } as const;
    if (writeCancelled) return { ...evidence, sourceMatch: 'READBACK_CANCELLED' };
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(controller.signal.reason);
      }, WRITE_READBACK_TIMEOUT_MS);
    });
    try {
      // Use the original stateful writer while it still holds the MODIFY lock.
      const observed = await Promise.race([
        this.client.getObjectSource(plan.object.sourceUrl, {
          version: 'workingArea', signal: controller.signal, existingStatefulSession: true
        }),
        deadline
      ]);
      const observedSourceHash = sourceHash(observed);
      const sourceMatch = observedSourceHash === plan.targetHash ? 'TARGET_MATCH'
        : observedSourceHash === plan.originalHash ? 'ORIGINAL_MATCH' : 'OTHER_SOURCE';
      return { ...evidence, sourceMatch, observedSourceHash };
    } catch (error) {
      const sourceMatch = controller.signal.aborted ? 'READBACK_TIMEOUT'
        : isRequestCancelled(error) ? 'READBACK_CANCELLED' : 'READBACK_FAILED';
      return { ...evidence, sourceMatch };
    } finally {
      clearTimeout(timeout);
    }
  }

  private async validateTransport(object: ResolvedAbapObject, transportRequest: string): Promise<ExistingTransportEvidence> {
    return validateExistingTransport(this.readClient, {
      objectName: object.objectName,
      objectType: object.objectType,
      packageName: object.packageName,
      checkUri: object.sourceUrl,
      exists: true,
      basisRelease: await this.releaseResolver?.()
    }, transportRequest, this.policy.sapUser, ['D', 'L', 'MODIFIABLE'],
    packageName => this.policy.assertTransportablePackage(packageName), this.readClient !== this.client);
  }

  private syntaxCheck(object: ResolvedAbapObject, source: string, client = this.client): Promise<SyntaxCheckResult[]> {
    return client.syntaxCheck(
      object.sourceUrl,
      object.activationUrl,
      source,
      object.mainProgram,
      'active'
    );
  }

  private async activateOrThrow(object: ResolvedAbapObject): Promise<void> {
    try {
      // Eclipse ADT activates function modules with the minimal name-and-URI
      // reference; their interface remains part of source/main.
      const activationMainProgram = object.objectType === 'FUNCTION_MODULE'
        ? undefined
        : object.mainProgram;
      // ED1/751 CLAS preaudit returns an inactive feed instead of activating source.
      // Both the new source and rollback restoration pass through this method.
      const preauditRequested = !(object.objectType === 'CLASS' && await this.releaseResolver?.() === 751);
      const activation = await this.client.activate(
        object.activationName,
        object.activationUrl,
        activationMainProgram,
        preauditRequested
      );
      if (!activation.success) {
        const diagnostic = summarizeActivation(activation);
        throw new SafeAbapError(
          'ACTIVATION_FAILED',
          'activate',
          diagnostic.messages.map(message => message.shortText).filter(Boolean).join('; ') || 'SAP activation failed.',
          { inactiveCount: activation.inactive.length, activation: diagnostic }
        );
      }
    } catch (error) {
      if (error instanceof SafeAbapError) {
        throw error;
      }
      throw new SafeAbapError(
        'ACTIVATION_FAILED',
        'activate',
        `Failed to activate ${object.objectName}: ${errorMessage(error)}`
      );
    }
  }

  /** Diagnostic reads must never initiate rollback writes or replace an existing activation failure. */
  private async recordClassInactiveScope(plan: ChangePlan, stage: string): Promise<void> {
    if (plan.object.objectType !== 'CLASS') return;
    try {
      if (await this.releaseResolver?.() !== 751) return;
      const reader = this.readClient as SafeAdtClient & {
        inactiveObjects?: () => Promise<InactiveObjectRecord[]>;
      };
      if (!reader.inactiveObjects) {
        await this.recordStage(plan, stage, false, 'Inactive scope could not be checked: feed reader unavailable.', false);
        return;
      }
      const records = await reader.inactiveObjects();
      if (!Array.isArray(records)) throw new Error('Invalid inactive feed');
      const key = (value: unknown) => String(value ?? '').trim().toLowerCase();
      const scope = new Set([key(plan.object.activationUrl)]);
      const selected = new Set<InactiveObjectRecord>();
      // Follow explicit parent edges only. Package siblings and name-prefix matches stay outside this class.
      for (const uri of scope) {
        for (const record of records) {
          const object = record.object;
          if (!object) continue;
          const objectUri = key(object['adtcore:uri']);
          if (objectUri === uri || key(object['adtcore:parentUri']) === uri) {
            selected.add(record);
            if (objectUri) scope.add(objectUri);
          }
        }
      }
      await this.recordStage(plan, stage, selected.size === 0,
        selected.size === 0 ? 'Target class inactive scope is clear; active source is verified separately.'
          : `Target class has ${selected.size} inactive reference(s). Inspect this class in ADT before further changes.`, false);
    } catch {
      await this.recordStage(plan, stage, false, 'Target class inactive scope could not be verified. Inspect this class in ADT.', false);
    }
  }

  private async recordStage(
    plan: ChangePlan,
    stage: string,
    success: boolean,
    message?: string,
    auditFailureIsFatal = true
  ): Promise<void> {
    plan.stages.push({ stage, success, timestamp: new Date().toISOString(), message });
    try {
      await this.audit.append(this.auditEvent(plan, stage, success, message));
    } catch (error) {
      if (auditFailureIsFatal) {
        throw error;
      }
    }
  }

  private auditEvent(plan: ChangePlan, eventType: string, success: boolean, errorSummary?: string): AuditEvent {
    return {
      correlationId: plan.changePlanId,
      changePlanId: plan.changePlanId,
      eventType,
      systemHost: plan.systemHost,
      client: plan.client,
      systemRole: this.policy.systemRole,
      objectType: plan.object.objectType,
      objectName: plan.object.objectName,
      parentObject: plan.object.parentObject,
      activationTarget: plan.object.activationUrl,
      transportRequest: plan.transportRequest,
      originalHash: plan.originalHash,
      targetHash: plan.targetHash,
      ...(plan.writeEvidence ? {
        resultSummary: `workingArea: ${plan.writeEvidence.sourceMatch} (write dispatch unknown)`,
        verificationHash: plan.writeEvidence.observedSourceHash,
        unknownOutcome: true
      } : {}),
      verifiedSourceHash: plan.verifiedSourceHash,
      sourceMatchType: plan.sourceMatchType,
      rollbackVerifiedSourceHash: plan.rollbackVerifiedSourceHash,
      rollbackSourceMatchType: plan.rollbackSourceMatchType,
      addedLines: plan.diffSummary.addedLines,
      removedLines: plan.diffSummary.removedLines,
      inputKind: plan.sourceInput?.kind,
      inputBytes: plan.sourceInput?.byteCount,
      success,
      errorCode: success ? undefined : plan.primaryError?.code,
      errorSummary,
      rollbackAttempted: plan.rollbackAttempted,
      rollbackSucceeded: plan.rollbackSucceeded,
      unlockSucceeded: plan.unlockSucceeded,
      confirmationMode: plan.confirmationMode,
      confirmationSource: plan.confirmationMode === 'auto-config' ? this.policy.codeChangeConfirmationSource : undefined
    };
  }
}

function compareObjectSources(object: ResolvedAbapObject, expectedSource: string, actualSource: string) {
  return object.objectType === 'FUNCTION_MODULE'
    ? compareFunctionModuleSources(expectedSource, actualSource)
    : compareSources(expectedSource, actualSource);
}

function assertSyntaxSuccess(messages: SyntaxCheckResult[], stage: string): void {
  const errors = messages.filter(message => isErrorSeverity(message.severity));
  if (errors.length > 0) {
    throw new SafeAbapError(
      'SYNTAX_CHECK_FAILED',
      stage,
      errors.map(error => `Line ${error.line}: ${error.text}`).join('; '),
      { errors }
    );
  }
}

function isErrorSeverity(value: string): boolean {
  return ['E', 'A', 'X', 'ERROR', 'ABORT', 'EXIT'].includes(String(value || '').trim().toUpperCase());
}

function asSafeError(error: unknown): SafeAbapError {
  if (error instanceof SafeAbapError) {
    return error;
  }
  return new SafeAbapError('VERIFY_FAILED', 'apply', errorMessage(error));
}

function lineCount(source: string): number {
  return splitSourceLines(source).length;
}


function inspectPageValue(value: number | undefined, field: string, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value <= 0 || value > maximum) {
    throw new SafeAbapError(
      'VALIDATION_FAILED',
      'inspect',
      `${field} must be a positive integer no greater than ${maximum}.`
    );
  }
  return value;
}

function inspectSourceHash(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length !== 64 || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new SafeAbapError('VALIDATION_FAILED', 'inspect', 'ifSourceHash must be a 64-character hexadecimal SHA-256 hash.');
  }
  return value.toLowerCase();
}
