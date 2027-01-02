import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApplicationChannel,
  ApplicationEventType,
  CreateApplicationDto,
  DEFAULT_HEADER_INFOS,
  JobApplicationStatus,
} from '../../../shared/jobApplications.type';
import {
  appliedOnToDb,
  BROWSER_ORIGIN,
  JobApplicationManager,
  normalizeUrl,
} from './jobApplicationManager';

const NOW = new Date('2026-12-20T14:30:00.000Z');
const manager = JobApplicationManager.getInstance();
const tempDirs: string[] = [];

const makeDraft = (overrides: {
  company?: string;
  title?: string;
  url?: string;
  description?: string;
  status?: JobApplicationStatus;
} = {}): CreateApplicationDto => ({
  title: overrides.title ?? 'Senior Engineer',
  status: overrides.status ?? JobApplicationStatus.DRAFT,
  selection: {
    headerInfos: { ...DEFAULT_HEADER_INFOS, customLinks: {} },
    selectedExpIds: [],
    selectedProjectIds: [],
    selectedBullets: {},
    selectedSkillsIds: [],
    selectedEducationIds: [],
  },
  jobInfos: {
    title: overrides.title ?? 'Senior Engineer',
    company: overrides.company ?? 'Acme Corp',
    url: overrides.url ?? '',
    description: overrides.description ?? '',
  },
});

const localNoonToDb = (year: number, month: number, day: number): string =>
  new Date(year, month - 1, day, 12).toISOString().slice(0, 19).replace('T', ' ');

let currentDir = '';

beforeEach(() => {
  currentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvmaker-job-apps-'));
  tempDirs.push(currentDir);
  manager.connect(currentDir);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  const internal = manager as unknown as {
    jobApplicationDb?: { getDbInstance?: () => { close: () => void } };
  };
  try {
    internal.jobApplicationDb?.getDbInstance?.().close();
  } catch {
    // ignore if already closed
  }
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('appliedOnToDb', () => {
  it('keeps the exact timestamp for today and stores earlier days at local noon', () => {
    expect(appliedOnToDb('2026-12-20', NOW)).toBe('2026-12-20 14:30:00');
    expect(appliedOnToDb('2026-12-10', NOW)).toBe(localNoonToDb(2026, 12, 10));
  });

  it('refuses future dates, nonexistent dates, empty strings and dates before 1990', () => {
    expect(() => appliedOnToDb('2026-12-21', NOW)).toThrow(/future/);
    expect(() => appliedOnToDb('2026-02-30', NOW)).toThrow(/does not exist/);
    expect(() => appliedOnToDb('', NOW)).toThrow(/Pick a date/);
    expect(() => appliedOnToDb('1989-12-31', NOW)).toThrow(/too far in the past/);
  });
});

describe('normalizeUrl', () => {
  it('adds https:// when missing and keeps empty inputs empty', () => {
    expect(normalizeUrl('')).toBe('');
    expect(normalizeUrl('   ')).toBe('');
    expect(normalizeUrl(null)).toBe('');
    expect(normalizeUrl('linkedin.com/jobs/1')).toBe('https://linkedin.com/jobs/1');
    expect(normalizeUrl('http://example.com/role')).toBe('http://example.com/role');
  });

  it('refuses javascript: links, localhost and malformed addresses', () => {
    expect(() => normalizeUrl('javascript:alert(1)')).toThrow(/web address/);
    expect(() => normalizeUrl('http://localhost:3000/jobs')).toThrow(/web address/);
    expect(() => normalizeUrl('localhost')).toThrow(/web address/);
    expect(() => normalizeUrl('not a url')).toThrow(/web address/);
  });
});

describe('recordBrowserApplication', () => {
  it('creates an application, records its origin and stores a plain numeric salary', () => {
    const keywords = vi.fn(() => ['typescript', 'node']);
    const result = manager.recordBrowserApplication(
      {
        company: 'Acme Corp',
        title: 'Backend Engineer',
        appliedOn: '2026-12-18',
        url: 'example.com/jobs/42',
        description: 'Build reliable services.',
        salary: '85000',
        channel: ApplicationChannel.COMPANY_SITE,
      },
      keywords,
      NOW,
    );

    expect(result.action).toBe('created');
    expect(keywords).toHaveBeenCalledTimes(1);
    expect(result.application).toMatchObject({
      company_name: 'Acme Corp',
      job_title: 'Backend Engineer',
      status: JobApplicationStatus.APPLIED,
      url: 'https://example.com/jobs/42',
      salary: 85000,
      channel: ApplicationChannel.COMPANY_SITE,
      applied_at: localNoonToDb(2026, 12, 18),
      keywords: ['typescript', 'node'],
    });
    const withTimeline = manager.getApplicationWithTimeline(result.application.id);
    expect(withTimeline?.events[0]?.description).toBe(BROWSER_ORIGIN);
  });

  it('promotes a prepared application to Applied and fills missing fields without calling keywords', () => {
    const id = manager.createApplication(
      makeDraft({ company: 'Acme Corp', title: 'Frontend Engineer', status: JobApplicationStatus.DRAFT }),
    );
    const keywords = vi.fn(() => ['react']);

    const result = manager.recordBrowserApplication(
      {
        company: 'Acme Corp',
        title: 'Frontend Engineer',
        appliedOn: '2026-12-20',
        url: 'https://example.com/jobs/99',
        description: 'Work on the desktop app.',
        channel: ApplicationChannel.LINKEDIN,
      },
      keywords,
      NOW,
    );

    expect(result.action).toBe('promoted');
    expect(result.application.id).toBe(id);
    expect(result.application.status).toBe(JobApplicationStatus.APPLIED);
    expect(result.application.url).toBe('https://example.com/jobs/99');
    expect(result.application.description).toBe('Work on the desktop app.');
    expect(result.application.channel).toBe(ApplicationChannel.LINKEDIN);
    expect(result.application.applied_at).toBeTruthy();
    expect(keywords).not.toHaveBeenCalled();
  });

  it('treats the same application within 60 days as a duplicate and matches case/accents', () => {
    const first = manager.recordBrowserApplication(
      {
        company: 'Société Générale',
        title: 'Développeur Full Stack',
        appliedOn: '2026-11-01',
      },
      () => [],
      NOW,
    );
    const keywords = vi.fn(() => ['sql']);

    const duplicate = manager.recordBrowserApplication(
      {
        company: 'societe generale',
        title: 'developpeur  full stack',
        appliedOn: '2026-12-20',
      },
      keywords,
      NOW,
    );

    expect(duplicate.action).toBe('duplicate');
    expect(duplicate.application.id).toBe(first.application.id);
    expect(keywords).not.toHaveBeenCalled();
    expect(manager.getAllApplications()).toHaveLength(1);
  });

  it('creates a new application when the previous one was sent more than 60 days ago', () => {
    manager.recordBrowserApplication(
      {
        company: 'Acme Corp',
        title: 'Platform Engineer',
        appliedOn: '2026-10-01',
      },
      () => [],
      NOW,
    );

    const second = manager.recordBrowserApplication(
      {
        company: 'Acme Corp',
        title: 'Platform Engineer',
        appliedOn: '2026-12-20',
      },
      () => [],
      NOW,
    );

    expect(second.action).toBe('created');
    expect(manager.getAllApplications()).toHaveLength(2);
  });

  it.fails('stores the provided appliedOn date when promoting a prepared application', () => {
    manager.createApplication(
      makeDraft({ company: 'Acme Corp', title: 'QA Engineer', status: JobApplicationStatus.DRAFT }),
    );

    const result = manager.recordBrowserApplication(
      {
        company: 'Acme Corp',
        title: 'QA Engineer',
        appliedOn: '2026-12-10',
      },
      () => [],
      NOW,
    );

    expect(result.action).toBe('promoted');
    expect(result.application.applied_at).toBe(localNoonToDb(2026, 12, 10));
  });

  it.fails.each([
    ['$85,000', 85000],
    ['85k', 85000],
  ])('parses formatted extension salary %s as %i', (rawSalary, expected) => {
    const result = manager.recordBrowserApplication(
      {
        company: 'Acme Corp',
        title: `Engineer ${rawSalary}`,
        appliedOn: '2026-12-20',
        salary: rawSalary,
      },
      () => [],
      NOW,
    );

    expect(result.action).toBe('created');
    expect(result.application.salary).toBe(expected);
  });

  it.fails('matches a saved https://acme.com application when the browser sends the same link', () => {
    const existingId = manager.createApplication(
      makeDraft({
        company: 'Acme Corp',
        title: 'Staff Engineer',
        url: 'https://acme.com',
        status: JobApplicationStatus.DRAFT,
      }),
    );

    const result = manager.recordBrowserApplication(
      {
        company: 'Different Name Inc',
        title: 'Staff Engineer',
        appliedOn: '2026-12-20',
        url: 'https://acme.com',
      },
      () => [],
      NOW,
    );

    expect(result.action).toBe('promoted');
    expect(result.application.id).toBe(existingId);
  });
});

describe('updateStatus', () => {
  it('adds one history step per change and ignores setting the same status without a note', () => {
    const id = manager.createApplication(makeDraft());
    const initial = manager.getApplicationWithTimeline(id)!;
    expect(initial.events).toHaveLength(1);

    manager.updateStatus(id, JobApplicationStatus.DRAFT);
    expect(manager.getApplicationWithTimeline(id)!.events).toHaveLength(1);

    manager.updateStatus(id, JobApplicationStatus.APPLIED);
    const afterApplied = manager.getApplicationWithTimeline(id)!;
    expect(afterApplied.events).toHaveLength(2);
    expect(afterApplied.events[0]).toMatchObject({
      event_type: ApplicationEventType.STATUS_CHANGE,
      to_status: JobApplicationStatus.APPLIED,
    });
  });

  it('keeps the first applied_at when moving between later stages', () => {
    const app = manager.addPastApplication(
      {
        company: 'Acme Corp',
        title: 'Data Engineer',
        appliedOn: '2026-11-10',
        status: JobApplicationStatus.APPLIED,
        channel: ApplicationChannel.INDEED,
      },
      [],
      NOW,
    );
    const firstAppliedAt = app.applied_at;

    manager.updateStatus(app.id, JobApplicationStatus.INTERVIEW);
    manager.updateStatus(app.id, JobApplicationStatus.APPLIED);
    manager.updateStatus(app.id, JobApplicationStatus.OFFER);

    expect(manager.getApplicationWithTimeline(app.id)!.applied_at).toBe(firstAppliedAt);
  });
});

describe('markNoResponse and undoNoResponse', () => {
  it('closes only Applied applications and restores both status and history on undo', () => {
    const applied = manager.addPastApplication(
      {
        company: 'Silent Co',
        title: 'Backend Engineer',
        appliedOn: '2026-10-01',
        status: JobApplicationStatus.APPLIED,
        channel: ApplicationChannel.COMPANY_SITE,
      },
      [],
      NOW,
    );
    const interviewing = manager.addPastApplication(
      {
        company: 'Active Co',
        title: 'Backend Engineer',
        appliedOn: '2026-10-01',
        status: JobApplicationStatus.INTERVIEW,
        channel: ApplicationChannel.LINKEDIN,
      },
      [],
      NOW,
    );
    const draftId = manager.createApplication(
      makeDraft({ company: 'Draft Co', title: 'Backend Engineer', status: JobApplicationStatus.DRAFT }),
    );
    const eventsBefore = manager.getApplicationWithTimeline(applied.id)!.events;

    const closed = manager.markNoResponse([applied.id, interviewing.id, draftId, applied.id], NOW);
    expect(closed).toEqual([applied.id]);
    expect(manager.getApplicationWithTimeline(applied.id)!.status).toBe(JobApplicationStatus.NO_RESPONSE);
    expect(manager.getApplicationWithTimeline(applied.id)!.events).toHaveLength(eventsBefore.length + 1);
    expect(manager.getApplicationWithTimeline(interviewing.id)!.status).toBe(JobApplicationStatus.INTERVIEW);
    expect(manager.getApplicationWithTimeline(draftId)!.status).toBe(JobApplicationStatus.DRAFT);

    const restored = manager.undoNoResponse(closed);
    expect(restored).toBe(1);
    const afterUndo = manager.getApplicationWithTimeline(applied.id)!;
    expect(afterUndo.status).toBe(JobApplicationStatus.APPLIED);
    expect(afterUndo.events).toEqual(eventsBefore);
  });
});
