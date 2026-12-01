import { Injectable, inject } from '@angular/core';
import * as QRCode from 'qrcode';
import { buildDueAtFromLocalDateTime } from '../../../../core/utils/date.util';
import { FieldErrors } from '../../../../models/alert.model';
import { AttendanceSession } from '../../../../models/session.model';
import { AlertService } from '../../../../services/alert.service';
import { SessionService } from '../../../../services/session.service';
import { SessionsPageState } from './sessions.state';

/**
 * Sessions page flow only — API calls + orchestration.
 * Reads/writes `SessionsPageState`; does not own signals itself.
 */
@Injectable()
export class SessionsPageFlow {
  private readonly state = inject(SessionsPageState);
  private readonly sessionService = inject(SessionService);
  private readonly alerts = inject(AlertService);
  private dueCloseTimer: ReturnType<typeof setTimeout> | null = null;

  async reload(): Promise<void> {
    this.state.beginLoad();
    try {
      const [locations, sessions] = await Promise.all([
        this.sessionService.listActiveLocations(),
        this.sessionService.listSessions(),
      ]);
      this.state.setLocations(locations);
      this.state.setSessions(sessions);
      this.state.syncQrAfterReload(sessions);
      this.scheduleNextAutoClose(sessions);
    } catch (error) {
      this.state.setPageError(
        this.sessionService.mapError(error, 'Failed to load sessions from the API.'),
      );
    } finally {
      this.state.endLoad();
    }
  }

  openCreateDialog(): void {
    if (this.state.formBusy()) {
      return;
    }
    if (!this.state.deletingId()) {
      this.state.closeDeleteDialog();
    }
    this.state.openDialog();
  }

  openEditDialog(session: AttendanceSession): void {
    if (this.state.formBusy()) {
      return;
    }
    if (!this.state.deletingId()) {
      this.state.closeDeleteDialog();
    }
    this.state.openEditDialog(session);
  }

  closeCreateDialog(): void {
    this.state.closeDialog();
  }

  /** Clear a single field error while the teacher edits. */
  onFieldInput(field: 'title' | 'locationId' | 'dueDate' | 'dueTime'): void {
    this.state.clearFieldError(field);
    if (this.state.dialogError() && !this.state.hasAnyFieldError()) {
      this.state.setDialogError(null);
    }
  }

  async submitSessionForm(): Promise<void> {
    if (this.state.editTarget()) {
      await this.editSession();
      return;
    }
    await this.createSession();
  }

  async createSession(): Promise<void> {
    const validation = this.validateCreateForm();
    this.state.setFieldErrors(validation.fieldErrors);

    if (!validation.valid || !validation.dueAt) {
      this.state.setDialogError(validation.summary || 'Please fix the highlighted fields.');
      return;
    }

    const form = this.state.getForm();

    this.state.beginCreate();
    try {
      const session = await this.sessionService.createSession({
        title: form.title,
        locationId: form.locationId,
        dueAt: validation.dueAt,
        notifyStudents: form.notifyStudents,
      });
      this.state.createSucceeded(session.title, session.emailAlert);
      await this.reload();
      await this.showQr(session.id);
    } catch (error) {
      this.state.setDialogError(
        this.sessionService.mapError(error, 'Could not create the attendance session.'),
      );
    } finally {
      this.state.endCreate();
    }
  }

  async editSession(): Promise<void> {
    const target = this.state.editTarget();
    if (!target) {
      return;
    }

    const validation = this.validateEditForm();
    this.state.setFieldErrors(validation.fieldErrors);

    if (!validation.valid) {
      this.state.setDialogError(validation.summary || 'Please fix the highlighted fields.');
      return;
    }

    const form = this.state.getForm();

    this.state.beginEdit();
    try {
      const session = await this.sessionService.editSession(target.id, {
        title: form.title,
        locationId: form.locationId,
      });
      this.state.editSucceeded(session.title);
      await this.reload();
    } catch (error) {
      this.state.setDialogError(
        this.sessionService.mapError(error, 'Could not update the attendance session.'),
      );
    } finally {
      this.state.endEdit();
    }
  }

  async showQr(sessionId: string): Promise<void> {
    this.state.beginQrLoad(sessionId);
    try {
      const qr = await this.sessionService.getQr(sessionId);
      const dataUrl = await this.qrFromPayload(qr.payload);
      this.state.setQrResult(qr, dataUrl);
      this.state.startQrRefresh(() => {
        void this.refreshQrQuiet(sessionId);
      });
    } catch (error) {
      this.state.clearQrPanel();
      this.state.setPageError(
        this.sessionService.mapError(error, 'Could not load the session QR code.'),
      );
    } finally {
      this.state.endQrLoad();
    }
  }

  async refreshQrNow(): Promise<void> {
    const id = this.state.selectedSessionId();
    if (id) {
      await this.showQr(id);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.state.beginClose(sessionId);
    try {
      await this.sessionService.closeSession(sessionId);
      this.state.setPageSuccess('Session closed. QR codes are no longer issued.');
      if (this.state.selectedSessionId() === sessionId) {
        this.state.clearQrPanel();
      }
      await this.reload();
    } catch (error) {
      this.state.setPageError(
        this.sessionService.mapError(error, 'Could not close the session.'),
      );
    } finally {
      this.state.endClose();
    }
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    this.state.beginDelete(sessionId);
    try {
      await this.sessionService.deleteSession(sessionId);
      this.state.setPageSuccess('Session deleted and removed from the log.');
      await this.reload();
      return true;
    } catch (error) {
      this.state.setPageError(
        this.sessionService.mapError(error, 'Could not delete the session.'),
      );
      return false;
    } finally {
      this.state.endDelete();
    }
  }

  /** Open the confirmation dialog before any destructive API call. */
  askDelete(session: AttendanceSession): void {
    if (!this.state.formBusy()) {
      this.state.closeDialog();
    }
    this.state.requestDelete(session);
  }

  /** Close the confirmation dialog without deleting. */
  cancelDelete(): void {
    this.state.closeDeleteDialog();
  }

  /** Run the confirmed delete, then close the dialog (kept open on failure). */
  async deleteConfirmedSession(): Promise<void> {
    const target = this.state.deleteTarget();
    if (!target) {
      return;
    }
    const deleted = await this.deleteSession(target.id);
    if (deleted) {
      this.state.closeDeleteDialog();
    }
  }

  async copyPayload(): Promise<void> {
    const payload = this.state.qr()?.payload;
    if (!payload) {
      return;
    }
    try {
      await navigator.clipboard.writeText(payload);
      this.state.setPageSuccess('Attendance code copied.');
    } catch {
      this.state.setPageError('Could not copy to clipboard.');
    }
  }

  destroy(): void {
    this.clearAutoCloseTimer();
    this.state.stopQrRefresh();
  }

  private scheduleNextAutoClose(sessions: AttendanceSession[]): void {
    this.clearAutoCloseTimer();
    const nowMs = Date.now();
    let earliestMs: number | null = null;

    for (const session of sessions) {
      if (session.status !== 'Open' || !session.dueAt) {
        continue;
      }
      const dueMs = new Date(session.dueAt).getTime();
      if (Number.isNaN(dueMs)) {
        continue;
      }
      if (earliestMs === null || dueMs < earliestMs) {
        earliestMs = dueMs;
      }
    }

    if (earliestMs === null) {
      return;
    }

    const delayMs = Math.min(2_147_483_647, Math.max(1_000, earliestMs - nowMs + 500));
    this.dueCloseTimer = setTimeout(() => {
      void this.reload();
    }, delayMs);
  }

  private clearAutoCloseTimer(): void {
    if (this.dueCloseTimer) {
      clearTimeout(this.dueCloseTimer);
      this.dueCloseTimer = null;
    }
  }

  private validateTitleAndLocation(): {
    fieldErrors: FieldErrors;
    firstError: string;
  } {
    const form = this.state.getForm();
    const fieldErrors: FieldErrors = {
      title: null,
      locationId: null,
      dueDate: null,
      dueTime: null,
    };

    if (this.alerts.isBlank(form.title)) {
      fieldErrors['title'] = this.alerts.requiredMessage('Session title');
    } else if (form.title.length < 3) {
      fieldErrors['title'] = 'Enter a session title (at least 3 characters).';
    }

    if (this.alerts.isBlank(form.locationId)) {
      fieldErrors['locationId'] = this.alerts.requiredMessage('Campus location');
    } else if (
      !this.state.locations().some((location) => location.id === form.locationId)
    ) {
      fieldErrors['locationId'] = 'Choose an active campus location.';
    }

    const firstError = fieldErrors['title'] || fieldErrors['locationId'] || '';
    return { fieldErrors, firstError };
  }

  /** Edit may change title and campus location only — due stays as created. */
  private validateEditForm(): {
    valid: boolean;
    fieldErrors: FieldErrors;
    summary: string;
  } {
    const { fieldErrors, firstError } = this.validateTitleAndLocation();
    return {
      valid: !firstError,
      fieldErrors,
      summary: firstError,
    };
  }

  private validateCreateForm(): {
    valid: boolean;
    fieldErrors: FieldErrors;
    summary: string;
    dueAt: string | null;
  } {
    const { fieldErrors, firstError: titleLocationError } =
      this.validateTitleAndLocation();
    const form = this.state.getForm();
    let dueAt: string | null = null;

    const missingDate = this.alerts.isBlank(form.dueDate);
    const missingTime = this.alerts.isBlank(form.dueTime);
    if (missingDate) {
      fieldErrors['dueDate'] = this.alerts.requiredMessage('Due date');
    }
    if (missingTime) {
      fieldErrors['dueTime'] = this.alerts.requiredMessage('Due time');
    }
    if (!missingDate && !missingTime) {
      dueAt = buildDueAtFromLocalDateTime(form.dueDate, form.dueTime);
      if (!dueAt) {
        fieldErrors['dueDate'] = 'Enter a valid due date and time.';
        fieldErrors['dueTime'] = 'Enter a valid due date and time.';
      }
    }

    const firstError =
      titleLocationError || fieldErrors['dueDate'] || fieldErrors['dueTime'];

    return {
      valid: !firstError && Boolean(dueAt),
      fieldErrors,
      summary: firstError ?? '',
      dueAt,
    };
  }

  private async refreshQrQuiet(sessionId: string): Promise<void> {
    if (this.state.selectedSessionId() !== sessionId) {
      return;
    }
    try {
      const qr = await this.sessionService.getQr(sessionId);
      const dataUrl = await this.qrFromPayload(qr.payload);
      this.state.setQrResult(qr, dataUrl);
    } catch {
      this.state.clearQrPanel();
    }
  }

  /** Encode only the temporary attendance payload into the QR image. */
  private async qrFromPayload(rawPayload: string): Promise<string> {
    return QRCode.toDataURL(rawPayload, {
      width: 240,
      margin: 2,
      color: { dark: '#14532d', light: '#ffffff' },
    });
  }
}
