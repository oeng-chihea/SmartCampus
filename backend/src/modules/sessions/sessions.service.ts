import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { In, IsNull, LessThanOrEqual, Not, Repository } from 'typeorm';
import { USER_ROLES } from '../../common/constants/roles.constant';
import {
  QR_PAYLOAD_PREFIX,
  QR_TTL_SECONDS,
  SESSION_STATUS,
  type SessionStatus,
} from '../../common/constants/session.constant';
import { ATTENDANCE_STATUS } from '../../common/constants/status.constant';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { toIsoDate } from '../../common/utils/date.util';
import { AttendanceRecordEntity } from '../../database/entities/attendance-record.entity';
import { SessionEntity } from '../../database/entities/session.entity';
import { StudentEntity } from '../../database/entities/student.entity';
import { AuthService } from '../auth/auth.service';
import { LocationsService } from '../locations/locations.service';
import { MailService } from '../mail/mail.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { EditSessionDto } from './dto/edit-session.dto';
import {
  OpenSessionLiveDto,
  PaginatedSessionsResponseDto,
  QrResponseDto,
  SessionEmailAlertDto,
  SessionQrSnapshot,
  SessionResponseDto,
  SessionScanContext,
} from './dto/session-response.dto';

/**
 * Attendance sessions and short-lived QR tokens — persisted in MySQL.
 */
@Injectable()
export class SessionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionsService.name);
  private autoCloseTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @InjectRepository(SessionEntity)
    private readonly sessions: Repository<SessionEntity>,

    @InjectRepository(AttendanceRecordEntity)
    private readonly attendanceRecords: Repository<AttendanceRecordEntity>,
    private readonly locationsService: LocationsService,
    private readonly authService: AuthService,
    
    @InjectRepository(StudentEntity)
    private readonly students: Repository<StudentEntity>,
    private readonly mail: MailService,
  ) {}

  onModuleInit(): void {
    this.autoCloseTimer = setInterval(() => {
      void this.closeExpiredSessions().catch((error) =>
        this.logger.error('Failed to auto-close expired sessions', error),
      );
    }, 30_000);
    this.autoCloseTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.autoCloseTimer) {
      clearInterval(this.autoCloseTimer);
      this.autoCloseTimer = null;
    }
  }

  async create(
    dto: CreateSessionDto,
    actor: AuthenticatedUser,
  ): Promise<SessionResponseDto> {
    const location = await this.locationsService.findActiveById(dto.locationId);
    const teacher = await this.authService.findUserById(actor.userId);
    const teacherName = teacher?.name ?? 'Unknown teacher';

    const now = new Date();
    const dueAt = this.parseDueAt(dto.dueAt);
    const qr = this.issueQrToken(now);
    const session = this.sessions.create({
      id: this.nextSessionId(),
      title: dto.title.trim(),
      locationId: location.id,
      locationName: location.name,
      teacherId: actor.userId,
      teacherName,
      status: SESSION_STATUS.open,
      absentsFinalized: false,
      dueAt,
      createdAt: now,
      openedAt: now,
      closedAt: null,
      qrToken: qr.token,
      qrIssuedAt: qr.issuedAt,
      qrExpiresAt: qr.expiresAt,
    });

    await this.sessions.save(session);
    await this.locationsService.incrementSessionsUsing(location.id);

    const response = this.toResponse(session, actor, true);
    return dto.notifyStudents
      ? { ...response, emailAlert: await this.alertStudents(session) }
      : response;
  }

  async findAll(actor: AuthenticatedUser): Promise<SessionResponseDto[]> {
    await this.closeExpiredSessions();
    const rows = await this.sessions.find({
      order: { openedAt: 'DESC' },
    });

    const visible = rows.filter((session) => session.teacherId === actor.userId);

    return visible.map((session) => this.toResponse(session, actor, false));
  }

  /**
   * Paginated session list for pickers (attendance filter, etc.).
   * Default page size is 10; teachers only see their own sessions.
   */
  async findPage(
    actor: AuthenticatedUser,
    options: { page: number; limit: number; q?: string },
  ): Promise<PaginatedSessionsResponseDto> {
    await this.closeExpiredSessions();
    const page = Math.max(1, Math.floor(options.page) || 1);
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit) || 10));
    const q = options.q?.trim() ?? '';

    const qb = this.sessions
      .createQueryBuilder('session')
      .orderBy('session.openedAt', 'DESC');

    qb.andWhere('session.teacherId = :teacherId', {
      teacherId: actor.userId,
    });

    if (q) {
      qb.andWhere(
        '(LOWER(session.title) LIKE :q OR LOWER(session.locationName) LIKE :q OR LOWER(session.teacherName) LIKE :q)',
        { q: `%${q.toLowerCase()}%` },
      );
    }

    const total = await qb.getCount();
    const rows = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getMany();

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      items: rows.map((session) => this.toResponse(session, actor, false)),
      pagination: { page, limit, total, totalPages },
    };
  }

  /**
   * Live open sessions for teacher + student UIs.
   * Rotates expired QR tokens so both sides share the same current code.
   */
  async listOpenLive(
    viewer?: AuthenticatedUser,
  ): Promise<OpenSessionLiveDto[]> {
    await this.closeExpiredSessions();
    const rows = await this.sessions.find({
      where: { status: SESSION_STATUS.open },
      order: { openedAt: 'DESC' },
    });
    const attended = await this.presentSessionIds(viewer, rows);

    const live: OpenSessionLiveDto[] = [];
    for (const session of rows) {
      if (!attended.has(session.id)) {
        live.push(await this.toOpenLive(session));
      }
    }
    return live;
  }

  async findOne(
    id: string,
    actor: AuthenticatedUser,
  ): Promise<SessionResponseDto> {
    await this.closeExpiredSessions();
    const session = await this.requireSession(id);
    this.assertCanAccess(session, actor);
    return this.toResponse(session, actor, true);
  }

  /**
   * Returns the current short-lived QR for an open session.
   * Rotates automatically when the previous token has expired.
   */
  async getQr(id: string, actor: AuthenticatedUser): Promise<QrResponseDto> {
    await this.closeExpiredSessions();
    const session = await this.requireSession(id);
    this.assertCanManage(session, actor);

    if (session.status !== SESSION_STATUS.open) {
      throw new ForbiddenException(
        'Cannot issue a QR code for a closed session',
      );
    }

    await this.ensureFreshQr(session);
    return this.toQrResponse(session);
  }

  /**
   * Update title and campus location on an existing session.
   * dueAt is frozen at create so later edits cannot move student attendance to another day.
   * Session owner only. Does not rotate QR, change status, or reopen a closed session.
   * Open sessions that move to another Active location transfer the usage counter.
   */
  async edit(
    id: string,
    dto: EditSessionDto,
    actor: AuthenticatedUser,
  ): Promise<SessionResponseDto> {
    await this.closeExpiredSessions();
    const session = await this.requireSession(id);
    this.assertCanManage(session, actor);

    const location = await this.locationsService.findActiveById(dto.locationId);
    const previousLocationId = session.locationId;
    const locationChanged = previousLocationId !== location.id;

    session.title = dto.title.trim();
    session.locationId = location.id;
    session.locationName = location.name;
    await this.sessions.save(session);

    if (locationChanged && session.status === SESSION_STATUS.open) {
      await this.locationsService.decrementSessionsUsing(previousLocationId);
      await this.locationsService.incrementSessionsUsing(location.id);
    }

    return this.toResponse(
      session,
      actor,
      session.status === SESSION_STATUS.open,
    );
  }

  async close(
    id: string,
    actor: AuthenticatedUser,
  ): Promise<SessionResponseDto> {
    const session = await this.requireSession(id);
    this.assertCanManage(session, actor);

    await this.markClosed(session, new Date());

    return this.toResponse(session, actor, false);
  }

  async closeExpiredSessions(now: Date = new Date()): Promise<number> {
    const candidates = await this.sessions.find({
      where: {
        status: SESSION_STATUS.open,
        dueAt: LessThanOrEqual(now),
      },
    });
    let closedCount = 0;
    for (const session of candidates) {
      if (this.isPastDue(session, now)) {
        await this.markClosed(session, session.dueAt ?? now);
        closedCount += 1;
      }
    }
    return closedCount;
  }

  private async markClosed(
    session: SessionEntity,
    closedAt: Date = new Date(),
  ): Promise<void> {
    if (session.status === SESSION_STATUS.closed) {
      return;
    }
    session.status = SESSION_STATUS.closed;
    session.closedAt = closedAt;
    session.qrToken = null;
    session.qrIssuedAt = null;
    session.qrExpiresAt = null;
    await this.sessions.save(session);
    await this.locationsService.decrementSessionsUsing(session.locationId);
  }

  /**
   * Permanently delete a session (open or closed).
   * Also deletes every student attendance row for that session so “My attendance”
   * on the student scan page no longer shows those records.
   * Open sessions also release the location usage counter.
   */
  async remove(id: string, actor: AuthenticatedUser): Promise<void> {
    const session = await this.requireSession(id);
    this.assertCanManage(session, actor);

    const wasOpen = session.status === SESSION_STATUS.open;

    // Cascade: remove every student attendance row for this session (column session_id).
    await this.deleteAttendanceForSession(id);

    await this.sessions.remove(session);

    if (wasOpen) {
      await this.locationsService.decrementSessionsUsing(session.locationId);
    }
  }

  /**
   * Validate a student scan against an open session's current QR.
   * Used by AttendanceService only — no teacher ownership check.
   */
  async resolveOpenSessionForScan(
    sessionId: string,
    token: string,
    now: Date = new Date(),
  ): Promise<SessionScanContext> {
    const session = await this.requireSession(sessionId);

    if (session.status !== SESSION_STATUS.open) {
      throw new ForbiddenException(
        'This session is closed. Attendance is no longer accepted.',
      );
    }

    if (this.isPastDue(session, now)) {
      await this.markClosed(session, session.dueAt ?? now);
      throw new ForbiddenException(
        'Attendance for this session is closed. The due time has passed.',
      );
    }

    if (
      !session.qrToken ||
      this.isQrExpired(session, now) ||
      session.qrToken !== token
    ) {
      throw new ForbiddenException(
        'QR code is invalid or expired. Ask your teacher to refresh the QR.',
      );
    }

    return {
      id: session.id,
      title: session.title,
      locationId: session.locationId,
      locationName: session.locationName,
      openedAt: session.openedAt,
      dueAt: session.dueAt,
    };
  }

  private async requireSession(id: string): Promise<SessionEntity> {
    const session = await this.sessions.findOne({ where: { id } });
    if (!session) {
      throw new NotFoundException(`Session ${id} not found`);
    }
    return session;
  }

  private assertCanAccess(
    session: SessionEntity,
    actor: AuthenticatedUser,
  ): void {
    if (session.teacherId === actor.userId) {
      return;
    }
    throw new ForbiddenException('You cannot access this session');
  }

  private assertCanManage(
    session: SessionEntity,
    actor: AuthenticatedUser,
  ): void {
    if (session.teacherId === actor.userId) {
      return;
    }
    throw new ForbiddenException('You cannot manage this session');
  }

  private issueQrToken(issuedAt: Date = new Date()): {
    token: string;
    issuedAt: Date;
    expiresAt: Date;
  } {
    return {
      token: randomBytes(16).toString('hex'),
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + QR_TTL_SECONDS * 1000),
    };
  }

  private async ensureFreshQr(session: SessionEntity): Promise<void> {
    if (!session.qrToken || this.isQrExpired(session)) {
      const qr = this.issueQrToken();
      session.qrToken = qr.token;
      session.qrIssuedAt = qr.issuedAt;
      session.qrExpiresAt = qr.expiresAt;
      await this.sessions.save(session);
    }
  }

  private isQrExpired(session: SessionEntity, now: Date = new Date()): boolean {
    if (!session.qrExpiresAt) {
      return true;
    }
    return now.getTime() >= session.qrExpiresAt.getTime();
  }

  private toQrResponse(session: SessionEntity): QrResponseDto {
    return {
      sessionId: session.id,
      token: session.qrToken as string,
      issuedAt: toIsoDate(session.qrIssuedAt as Date),
      expiresAt: toIsoDate(session.qrExpiresAt as Date),
      ttlSeconds: QR_TTL_SECONDS,
      payload: `${QR_PAYLOAD_PREFIX}|${session.id}|${session.qrToken}`,
    };
  }

  private async toOpenLive(
    session: SessionEntity,
  ): Promise<OpenSessionLiveDto> {
    await this.ensureFreshQr(session);
    const location = await this.locationsService.findOne(session.locationId);
    return {
      id: session.id,
      title: session.title,
      locationId: location.id,
      locationName: session.locationName,
      latitude: location.latitude,
      longitude: location.longitude,
      radiusMeters: location.radiusMeters,
      teacherName: session.teacherName,
      dueAt: session.dueAt ? toIsoDate(session.dueAt) : null,
      openedAt: toIsoDate(session.openedAt),
      qr: this.toQrResponse(session),
    };
  }

  private async presentSessionIds(
    viewer: AuthenticatedUser | undefined,
    sessions: SessionEntity[],
  ): Promise<Set<string>> {
    if (viewer?.role !== USER_ROLES.student || sessions.length === 0) {
      return new Set();
    }
    const records = await this.attendanceRecords.find({
      where: {
        userId: viewer.userId,
        sessionId: In(sessions.map((session) => session.id)),
        attendanceStatus: ATTENDANCE_STATUS.present,
      },
      select: { sessionId: true },
    });
    return new Set(records.map((record) => record.sessionId));
  }

  private async alertStudents(
    session: SessionEntity,
  ): Promise<SessionEmailAlertDto> {
    const students = await this.students.find({
      where: {
        userId: Not(IsNull()),
        loginEnabled: true,
        status: Not('Inactive'),
      },
      select: { email: true },
    });
    const recipients = [
      ...new Set(students.map((student) => student.email.trim().toLowerCase())),
    ].filter(Boolean);

    if (recipients.length > 0) {
      void this.mail
        .sendSessionOpened(recipients, session)
        .catch((error) => this.logger.error('Session alert failed', error));
    }

    return {
      recipients: recipients.length,
      sent: this.mail.isConfigured && recipients.length > 0,
    };
  }

  private toResponse(
    session: SessionEntity,
    actor: AuthenticatedUser,
    includeQr: boolean,
  ): SessionResponseDto {
    const canSeeQr =
      includeQr &&
      session.status === SESSION_STATUS.open &&
      session.teacherId === actor.userId;

    let currentQr: SessionQrSnapshot | null | undefined;
    if (
      canSeeQr &&
      session.qrToken &&
      session.qrIssuedAt &&
      session.qrExpiresAt &&
      !this.isQrExpired(session)
    ) {
      currentQr = {
        token: session.qrToken,
        issuedAt: toIsoDate(session.qrIssuedAt),
        expiresAt: toIsoDate(session.qrExpiresAt),
      };
    } else if (canSeeQr) {
      currentQr = null;
    }

    return {
      id: session.id,
      title: session.title,
      locationId: session.locationId,
      locationName: session.locationName,
      teacherId: session.teacherId,
      teacherName: session.teacherName,
      status: session.status as SessionStatus,
      dueAt: session.dueAt ? toIsoDate(session.dueAt) : null,
      createdAt: toIsoDate(session.createdAt),
      openedAt: toIsoDate(session.openedAt),
      closedAt: session.closedAt ? toIsoDate(session.closedAt) : null,
      ...(canSeeQr ? { currentQr } : {}),
    };
  }

  /** Parse teacher-provided ISO dueAt. Any valid instant is allowed. */
  private parseDueAt(raw: string): Date {
    const dueAt = new Date(raw);
    if (Number.isNaN(dueAt.getTime())) {
      throw new BadRequestException(
        'Due time is invalid. Choose a valid date and time.',
      );
    }
    return dueAt;
  }

  private isPastDue(session: SessionEntity, now: Date = new Date()): boolean {
    if (!session.dueAt) {
      return false;
    }
    return now.getTime() >= new Date(session.dueAt).getTime();
  }

  private async deleteAttendanceForSession(sessionId: string): Promise<void> {
    await this.attendanceRecords
      .createQueryBuilder()
      .delete()
      .from(AttendanceRecordEntity)
      .where('session_id = :sessionId', { sessionId })
      .execute();
  }

  private nextSessionId(): string {
    return `sess-${randomBytes(6).toString('hex')}`;
  }
}
