import { Component, DestroyRef, computed, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Subject, debounceTime, distinctUntilChanged } from 'rxjs';
import {
  AdminPasswordResetResponse,
  AdminService,
  AdminUser,
  UserDeletionPreview,
  WhisperReport,
} from '../../core/services/admin.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeCardComponent,
  ForgeConfirmService,
  ForgeEmptyStateComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgePageComponent,
  ForgeSelectDirective,
  ForgeSkeletonComponent,
  ForgeSpinnerComponent,
  ForgeTab,
  ForgeTabsComponent,
} from '../../shared/ui';

@Component({
  selector: 'app-admin',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeCardComponent,
    ForgeEmptyStateComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgePageComponent,
    ForgeSelectDirective,
    ForgeSkeletonComponent,
    ForgeSpinnerComponent,
    ForgeTabsComponent,
  ],
  templateUrl: './admin.component.html',
  styleUrl: './admin.component.css',
})
export class AdminComponent implements OnInit {
  currentTab = signal<'users' | 'reports'>('users');
  searchQuery = signal<string>('');
  reportStatusFilter = signal<string>('all');

  users = signal<AdminUser[]>([]);
  totalUsers = signal<number>(0);
  isLoadingUsers = signal<boolean>(false);
  currentPage = signal<number>(1);
  pageSize = signal<number>(10);

  totalPages = computed(() => Math.max(1, Math.ceil(this.totalUsers() / this.pageSize())));
  showingRangeStart = computed(() =>
    this.totalUsers() === 0 ? 0 : (this.currentPage() - 1) * this.pageSize() + 1
  );
  showingRangeEnd = computed(() =>
    Math.min(this.totalUsers(), this.currentPage() * this.pageSize())
  );

  reports = signal<WhisperReport[]>([]);
  isLoadingReports = signal<boolean>(false);

  readonly adminTabs = computed<ForgeTab[]>(() => [
    { id: 'users', label: `👤 Users (${this.totalUsers()})` },
    { id: 'reports', label: `🚩 Whisper Reports (${this.reports().length})` },
  ]);

  readonly reportFilters = [
    { id: 'all', label: 'All' },
    { id: 'open', label: 'Open' },
    { id: 'resolved', label: 'Resolved' },
    { id: 'dismissed', label: 'Dismissed' },
  ];

  /** Placeholder rows while a list loads, so the table doesn't jump in. */
  readonly skeletonRows = [0, 1, 2, 3, 4];

  setTab(id: string): void {
    this.currentTab.set(id === 'reports' ? 'reports' : 'users');
  }

  // Deletion Modal state
  showDeleteModal = signal<boolean>(false);
  selectedUser = signal<AdminUser | null>(null);
  deletionPreview = signal<UserDeletionPreview | null>(null);
  confirmUsername = signal<string>('');
  isDeleting = signal<boolean>(false);

  // Whisper Report Inspection Modal state
  showReportModal = signal<boolean>(false);
  selectedReport = signal<WhisperReport | null>(null);
  resolutionNote = signal<string>('');
  isUpdatingReport = signal<boolean>(false);
  updatingReportAction = signal<'resolved' | 'dismissed' | null>(null);

  // Admin Password Reset Modal state
  isResettingUserId = signal<string | null>(null);
  showResetPasswordModal = signal<boolean>(false);
  resetPasswordResult = signal<AdminPasswordResetResponse | null>(null);
  copiedTempPassword = signal<boolean>(false);

  private readonly destroyRef = inject(DestroyRef);
  private readonly confirmService = inject(ForgeConfirmService);
  private readonly searchTerms$ = new Subject<string>();
  private usersRequestSeq = 0;

  constructor(
    private adminService: AdminService,
    private rollToast: RollToastService
  ) {
    this.searchTerms$
      .pipe(debounceTime(300), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.currentPage.set(1);
        this.loadUsers();
      });
  }

  ngOnInit(): void {
    this.loadUsers();
    this.loadReports();
  }

  loadUsers(): void {
    const seq = ++this.usersRequestSeq;
    this.isLoadingUsers.set(true);
    const skip = (this.currentPage() - 1) * this.pageSize();
    this.adminService
      .getUsers(this.searchQuery(), skip, this.pageSize())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (resp) => {
        if (seq !== this.usersRequestSeq) return;
        this.users.set(resp.users);
        this.totalUsers.set(resp.total);
        this.isLoadingUsers.set(false);
      },
      error: (err) => {
        if (seq !== this.usersRequestSeq) return;
        this.isLoadingUsers.set(false);
        this.rollToast.showMessage('⚠️ ERROR', err?.error?.detail || 'Failed to load users.');
      },
    });
  }

  onSearchChange(term: string): void {
    this.searchQuery.set(term);
    this.searchTerms$.next(term);
  }

  onPageSizeChange(size: number): void {
    this.pageSize.set(Number(size) || 10);
    this.currentPage.set(1);
    this.loadUsers();
  }

  prevPage(): void {
    if (this.currentPage() > 1) {
      this.currentPage.set(this.currentPage() - 1);
      this.loadUsers();
    }
  }

  nextPage(): void {
    if (this.currentPage() < this.totalPages()) {
      this.currentPage.set(this.currentPage() + 1);
      this.loadUsers();
    }
  }

  openDeleteModal(user: AdminUser): void {
    this.selectedUser.set(user);
    this.confirmUsername.set('');
    this.deletionPreview.set(null);
    this.showDeleteModal.set(true);

    this.adminService
      .getDeletionPreview(user.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (preview) => {
        this.deletionPreview.set(preview);
      },
      error: (err) => {
        this.rollToast.showMessage('⚠️ ERROR', err?.error?.detail || 'Failed to load deletion preview.');
        this.showDeleteModal.set(false);
      },
    });
  }

  confirmDelete(): void {
    const user = this.selectedUser();
    const preview = this.deletionPreview();
    if (!user || !preview || !preview.can_delete) return;
    if (this.confirmUsername().trim() !== user.username) return;

    this.isDeleting.set(true);
    this.adminService
      .deleteUser(user.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: () => {
        this.isDeleting.set(false);
        this.showDeleteModal.set(false);
        this.rollToast.showMessage('🗑️ USER DELETED', `User ${user.username} was permanently removed.`);
        this.loadUsers();
      },
      error: (err) => {
        this.isDeleting.set(false);
        this.rollToast.showMessage('⚠️ DELETE FAILED', err?.error?.detail || 'Failed to delete user.');
      },
    });
  }

  loadReports(): void {
    this.isLoadingReports.set(true);
    this.adminService
      .getReports(this.reportStatusFilter())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (data) => {
        this.reports.set(data);
        this.isLoadingReports.set(false);
      },
      error: (err) => {
        this.isLoadingReports.set(false);
        this.rollToast.showMessage('⚠️ ERROR', err?.error?.detail || 'Failed to load whisper reports.');
      },
    });
  }

  onReportFilterChange(status: string): void {
    this.reportStatusFilter.set(status);
    this.loadReports();
  }

  inspectReport(report: WhisperReport): void {
    this.selectedReport.set(null);
    this.resolutionNote.set('');
    this.showReportModal.set(true);

    this.adminService
      .getReportDetail(report.report_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (detail) => {
        this.selectedReport.set(detail);
        this.resolutionNote.set(detail.resolution_note || '');
      },
      error: (err) => {
        this.rollToast.showMessage('⚠️ ERROR', err?.error?.detail || 'Failed to load report details.');
        this.showReportModal.set(false);
      },
    });
  }

  updateReportStatus(status: 'resolved' | 'dismissed'): void {
    const rep = this.selectedReport();
    if (!rep) return;

    this.isUpdatingReport.set(true);
    this.updatingReportAction.set(status);
    this.adminService.updateReport(rep.report_id, {
      status,
      resolution_note: this.resolutionNote().trim() || undefined,
    }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.isUpdatingReport.set(false);
        this.updatingReportAction.set(null);
        this.showReportModal.set(false);
        this.rollToast.showMessage('✅ REPORT UPDATED', `Report marked as ${status}.`);
        this.loadReports();
      },
      error: (err) => {
        this.isUpdatingReport.set(false);
        this.updatingReportAction.set(null);
        this.rollToast.showMessage('⚠️ ERROR', err?.error?.detail || 'Failed to update report status.');
      },
    });
  }

  trackUser(_index: number, user: AdminUser): string {
    return user.id;
  }

  trackReport(_index: number, report: WhisperReport): string {
    return report.report_id;
  }

  async requestPasswordReset(user: AdminUser): Promise<void> {
    if (user.is_admin || user.is_demo || this.isResettingUserId()) return;

    const confirmed = await this.confirmService.ask({
      title: 'Reset User Password',
      message: `Issue a one-time temporary password for "${user.username}"? All existing sessions for this user will be invalidated and they will have to set a new password upon login.`,
      confirmLabel: 'Issue Temp Password',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.isResettingUserId.set(user.id);
    this.copiedTempPassword.set(false);
    this.adminService
      .resetUserPassword(user.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isResettingUserId.set(null);
          this.resetPasswordResult.set(res);
          this.showResetPasswordModal.set(true);
          this.rollToast.showMessage(
            '🔑 PASSWORD RESET',
            `Issued one-time temporary password for ${res.username}.`
          );
          this.loadUsers();
        },
        error: (err) => {
          this.isResettingUserId.set(null);
          this.rollToast.showMessage(
            '⚠️ RESET FAILED',
            err?.error?.detail || 'Failed to reset user password.'
          );
        },
      });
  }

  async copyTemporaryPassword(): Promise<void> {
    const temp = this.resetPasswordResult()?.temporary_password;
    if (!temp) return;
    try {
      await navigator.clipboard.writeText(temp);
      this.copiedTempPassword.set(true);
      this.rollToast.showMessage('📋 COPIED', 'Temporary password copied to clipboard.');
    } catch {
      this.rollToast.showMessage('⚠️ COPY FAILED', 'Select and copy the temporary password manually.');
    }
  }

  closeResetPasswordModal(): void {
    this.showResetPasswordModal.set(false);
    this.resetPasswordResult.set(null);
    this.copiedTempPassword.set(false);
  }
}
