import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseYamlSafe } from '../yaml-safe.mjs';

interface WorkflowInput {
  description?: string;
  type?: string;
  required?: boolean;
  default?: string | boolean;
  options?: string[];
}

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
  'working-directory'?: string;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  needs?: string | string[];
  environment?: { name?: string; deployment?: boolean };
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  concurrency?: {
    group?: string;
    queue?: string;
    'cancel-in-progress'?: boolean;
  };
  env?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface WorkflowTriggers {
  issues?: { types?: string[] };
  workflow_dispatch?: {
    inputs?: Record<string, WorkflowInput>;
  } | null;
  workflow_run?: {
    workflows?: string[];
    types?: string[];
  };
  [key: string]: unknown;
}

interface WorkflowDoc {
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  on?: WorkflowTriggers;
  true?: WorkflowTriggers;
  concurrency?: {
    group?: string;
    queue?: string;
    'cancel-in-progress'?: boolean;
  };
  jobs: Record<string, WorkflowJob>;
}

function loadWorkflow(name: string): WorkflowDoc {
  const raw = readFileSync(`.github/workflows/${name}`, 'utf8');
  return parseYamlSafe(raw) as WorkflowDoc;
}

function getTriggers(wf: WorkflowDoc): WorkflowTriggers {
  const triggers = wf.on ?? wf.true;
  if (!triggers || typeof triggers !== 'object') {
    throw new Error('Workflow trigger definition (on:) is missing');
  }
  return triggers;
}

function ghaExpr(expression: string): string {
  return `\${{ ${expression} }}`;
}

function actionSteps(job: WorkflowJob, action: string): WorkflowStep[] {
  return (job.steps ?? []).filter((step) =>
    step.uses?.startsWith(`${action}@`),
  );
}

function checkoutTargets(job: WorkflowJob): { ref: unknown; path: unknown }[] {
  return actionSteps(job, 'actions/checkout').map((step) => ({
    ref: step.with?.ref,
    path: step.with?.path,
  }));
}

const deployWorkflows = [
  {
    file: 'deploy-production.yml',
    environment: 'production',
    deployStepId: 'deploy',
    bundle: 'production-deploy-bundle',
  },
  {
    file: 'deploy-production-manual.yml',
    environment: 'production-manual',
    deployStepId: 'execute',
    bundle: 'production-manual-bundle',
  },
];

const releaseReadPermissions = {
  contents: 'read',
  issues: 'read',
  'pull-requests': 'read',
  checks: 'read',
  actions: 'read',
  deployments: 'read',
};

describe('workflow contracts', () => {
  it('keeps the documented Actions policy scoped to the audited workflows and their triggers', () => {
    const docs = readFileSync('docs/release-gate-operations.md', 'utf8');
    const payload = /<<'JSON'\n(\{[\s\S]*?\})\nJSON/.exec(docs)?.[1];
    if (!payload) throw new Error('Actions policy example missing');
    const policy = JSON.parse(payload);
    const audited = [
      'dependabot-auto-merge.yml',
      'dependabot-skill-sync.yml',
      'pr-verification.yml',
    ];
    const targets = readdirSync('.github/workflows').filter(
      (file) =>
        /\.ya?ml$/.test(file) &&
        'pull_request_target' in getTriggers(loadWorkflow(file)),
    );
    expect(targets.sort()).toEqual(audited);
    expect(policy.enforcement).toBe('active');
    expect(policy.conditions.workflow_path.exclude).toEqual([]);
    expect(policy.conditions.workflow_path.include.sort()).toEqual(
      audited.map((file) => `.github/workflows/${file}`),
    );
    const events = new Set(
      audited.flatMap((file) => Object.keys(getTriggers(loadWorkflow(file)))),
    );
    expect(docs).toContain(
      `対象の ${audited.length} ファイルと除外なし、${events.size} イベントの一致`,
    );
    expect(policy.rules).toHaveLength(1);
    expect(policy.rules[0].type).toBe('restrict_action_events');
    expect(policy.rules[0].parameters.allowed_events.sort()).toEqual(
      [...events].sort(),
    );
  });

  it('all workflows pin external actions, disable checkout credentials, and keep expressions out of shell scripts', () => {
    const files = readdirSync('.github/workflows').filter((file) =>
      /\.ya?ml$/.test(file),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const jobs = Object.values(loadWorkflow(file).jobs);
      expect(jobs.length, file).toBeGreaterThan(0);
      for (const job of jobs) {
        expect(job.steps?.length, file).toBeGreaterThan(0);
        for (const step of job.steps ?? []) {
          if (step.uses)
            expect(step.uses, file).toMatch(/^[^@]+@[a-f0-9]{40}$/);
          if (step.uses?.startsWith('actions/checkout@')) {
            expect(step.with?.['persist-credentials'], file).toBe(false);
            expect(step.with?.repository, file).toBeUndefined();
          }
          expect(step.run ?? '', file).not.toContain('${{');
        }
      }
    }
  });

  it.each(deployWorkflows)(
    '$file preserves production environment, stop-confirmation job name, and shared concurrency',
    ({ file, environment, deployStepId }) => {
      const wf = loadWorkflow(file);
      const deploy = wf.jobs.deploy;
      expect(wf.permissions).toEqual({});
      expect(wf.concurrency).toBeUndefined();
      expect(deploy.name ?? 'deploy').toBe('deploy');
      expect(deploy.if?.trim()).toMatch(
        /^github\.ref == 'refs\/heads\/main' &&/,
      );
      if (deployStepId === 'execute') {
        expect(
          deploy.steps?.find((step) => step.id === deployStepId)?.env
            ?.BASE_DEPLOYMENT_ID,
        ).toBe(ghaExpr('needs.verify-and-build.outputs.base_deployment_id'));
        expect(wf.jobs['verify-and-build'].outputs?.base_deployment_id).toBe(
          ghaExpr('steps.gate.outputs.base_deployment_id'),
        );
      }
      expect(deploy.concurrency).toEqual({
        group: 'production-deploy',
        queue: 'max',
        'cancel-in-progress': false,
      });
      expect(deploy.environment).toEqual({
        name: environment,
        deployment: false,
      });
      expect(deploy.needs).toBe('verify-and-build');
      expect(deploy.permissions).toEqual({
        ...releaseReadPermissions,
        deployments: 'write',
      });
      expect(
        deploy.steps?.find((step) => step.id === deployStepId)?.env
          ?.SELF_JOB_NAME,
      ).toBe('deploy');
      expect(wf.jobs['verify-and-build'].permissions).toEqual(
        releaseReadPermissions,
      );
      expect(wf.jobs['notify-post-deploy'].permissions).toEqual({
        deployments: 'read',
        actions: 'write',
      });
      if (deployStepId === 'deploy') {
        expect(wf.jobs['readonly-reconcile'].permissions).toEqual({
          actions: 'read',
          contents: 'read',
          issues: 'read',
          deployments: 'read',
        });
      }
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        if (jobId === 'deploy') continue;
        expect(job.environment, jobId).toBeUndefined();
      }
    },
  );

  it.each(deployWorkflows)(
    '$file confines Cloudflare credentials to the approved execution step',
    ({ file, deployStepId }) => {
      const wf = loadWorkflow(file);
      expect(wf.env).toBeUndefined();
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        expect(job.env).toBeUndefined();
        for (const step of job.steps ?? []) {
          const useCredentials = jobId === 'deploy' && step.id === deployStepId;
          if (useCredentials) {
            expect(step.env?.CLOUDFLARE_API_TOKEN).toBe(
              ghaExpr('secrets.CLOUDFLARE_API_TOKEN'),
            );
            expect(step.env?.CLOUDFLARE_ACCOUNT_ID).toBe(
              ghaExpr('secrets.CLOUDFLARE_ACCOUNT_ID'),
            );
          } else {
            expect(JSON.stringify(step.env ?? {})).not.toMatch(
              /CLOUDFLARE_|secrets\s*\.\s*(?!GITHUB_TOKEN\b)|secrets\s*\[/i,
            );
          }
          expect(JSON.stringify(step.with ?? {})).not.toMatch(/\bsecrets\b/);
        }
      }
      const candidate = wf.jobs['verify-and-build'].steps?.find(
        (step) => step['working-directory'] === '.target',
      );
      expect(candidate?.env).toEqual({
        SITE_URL: ghaExpr('vars.SITE_URL'),
        BUILD_GIT_SHA: ghaExpr('steps.gate.outputs.target_sha'),
        DEPLOY_REQUEST_ID: ghaExpr('steps.gate.outputs.deploy_request_id'),
      });
    },
  );

  it.each(deployWorkflows)(
    '$file builds the selected candidate and executes only trusted deploy scripts and dependencies',
    ({ file, deployStepId }) => {
      const wf = loadWorkflow(file);
      const build = wf.jobs['verify-and-build'];
      const deploy = wf.jobs.deploy;
      expect(checkoutTargets(build)).toEqual([
        { ref: 'refs/heads/main', path: '.gate' },
        { ref: ghaExpr('steps.gate.outputs.target_sha'), path: '.target' },
      ]);
      expect(checkoutTargets(deploy)).toEqual([
        { ref: 'refs/heads/main', path: '.gate' },
      ]);
      expect(
        actionSteps(deploy, 'pnpm/action-setup').map(
          (step) => step.with?.package_json_file,
        ),
      ).toEqual(['.gate/package.json']);
      const scriptSteps = deploy.steps?.filter(
        (step) => step.run !== undefined,
      );
      expect(scriptSteps?.map((step) => step.id)).toEqual([
        undefined,
        deployStepId,
      ]);
      expect(scriptSteps?.[0].run?.trim()).toBe(
        'set -euo pipefail\npnpm --dir .gate/tools/wrangler install --frozen-lockfile --ignore-scripts --ignore-pnpmfile',
      );
      expect(scriptSteps?.[0]['working-directory']).toBeUndefined();
      const execute = scriptSteps?.[1];
      expect(execute?.['working-directory']).toBeUndefined();
      const commands = execute?.run
        ?.split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('node '));
      expect(commands).toEqual(
        (deployStepId === 'deploy'
          ? ['deploy']
          : ['deploy', 'rollback', 'seed-baseline', 'reconcile']
        ).map((mode) => `node .gate/scripts/deploy-production.mjs ${mode}`),
      );
      expect(execute?.run).not.toMatch(/\.target\b|deploy-bundle\//);
      expect(build.steps?.find((step) => step.id === 'gate')?.run?.trim()).toBe(
        'set -euo pipefail\nnode .gate/scripts/deploy-production.mjs verify-and-build',
      );
    },
  );

  it.each(deployWorkflows)(
    '$file transfers the same run bundle and verifies its selected SHA and manifest',
    ({ file, bundle, deployStepId }) => {
      const wf = loadWorkflow(file);
      const build = wf.jobs['verify-and-build'];
      const deploy = wf.jobs.deploy;
      const artifactName = `${bundle}-${ghaExpr('github.run_id')}`;
      expect(
        actionSteps(build, 'actions/upload-artifact').map(
          (step) => step.with?.name,
        ),
      ).toEqual([artifactName]);
      expect(
        actionSteps(deploy, 'actions/download-artifact').map(
          (step) => step.with?.name,
        ),
      ).toEqual([artifactName]);
      expect(
        actionSteps(deploy, 'actions/download-artifact')[0].with?.['run-id'],
      ).toBeUndefined();
      expect(
        actionSteps(deploy, 'actions/download-artifact')[0].with?.repository,
      ).toBeUndefined();
      for (const output of [
        'should_deploy',
        'target_sha',
        'deploy_mode',
        'deploy_request_id',
        'base_deployed_sha',
        'hold_event_id',
        'pre_release_decision',
      ]) {
        expect(build.outputs?.[output], output).toBe(
          ghaExpr(`steps.gate.outputs.${output}`),
        );
      }
      expect(build.outputs?.manifest_sha256).toBe(
        ghaExpr('steps.manifest.outputs.manifest_sha256'),
      );
      const step = deploy.steps?.find(
        (candidate) => candidate.id === deployStepId,
      );
      expect(step?.env?.TARGET_SHA).toBe(
        ghaExpr(
          deployStepId === 'deploy'
            ? 'needs.verify-and-build.outputs.target_sha'
            : 'needs.verify-and-build.outputs.target_sha || inputs.target_sha',
        ),
      );
      expect(step?.env?.EXPECTED_MANIFEST_SHA256).toBe(
        ghaExpr('needs.verify-and-build.outputs.manifest_sha256'),
      );
      expect(step?.env?.DEPLOY_REQUEST_ID).toBe(
        ghaExpr('needs.verify-and-build.outputs.deploy_request_id'),
      );
      expect(step?.env?.BASE_DEPLOYED_SHA).toBe(
        ghaExpr('needs.verify-and-build.outputs.base_deployed_sha'),
      );
      expect(step?.env?.EXPECTED_HOLD_EVENT_ID).toBe(
        ghaExpr('needs.verify-and-build.outputs.hold_event_id'),
      );
      expect(step?.env?.PRE_RELEASE_DECISION).toBe(
        ghaExpr('needs.verify-and-build.outputs.pre_release_decision'),
      );
      if (deployStepId === 'deploy') {
        expect(step?.env?.EXPECTED_COMMENTS_SHA256).toBe(
          ghaExpr('needs.verify-and-build.outputs.comments_sha256'),
        );
        expect(build.outputs?.comments_sha256).toBe(
          ghaExpr('steps.gate.outputs.comments_sha256'),
        );
        expect(step?.env?.EXPECTED_PR_BODY_SHA256).toBe(
          ghaExpr('needs.verify-and-build.outputs.pr_body_sha256'),
        );
        expect(build.outputs?.pr_body_sha256).toBe(
          ghaExpr('steps.gate.outputs.pr_body_sha256'),
        );
      }
    },
  );

  it('PR verification and other privileged event handlers check out trusted code', () => {
    const cases = [
      {
        file: 'pr-verification.yml',
        job: 'check-pr',
        path: undefined,
        ref: 'main',
      },
      {
        file: 'pr-verification.yml',
        job: 'check-all',
        path: undefined,
        ref: 'main',
      },
      {
        file: 'dependabot-auto-merge.yml',
        job: 'auto-merge',
        path: '.base',
        ref: ghaExpr('github.event.repository.default_branch'),
      },
      {
        file: 'release-hold-status.yml',
        job: 'report',
        path: undefined,
        ref: ghaExpr('github.event.repository.default_branch'),
      },
      {
        file: 'post-deploy-reminder.yml',
        job: 'remind',
        path: undefined,
        ref: undefined,
      },
    ];
    const expectedPermissions = {
      'check-pr': {
        contents: 'read',
        'pull-requests': 'write',
        issues: 'read',
        deployments: 'read',
        actions: 'read',
        checks: 'read',
      },
      'check-all': {
        contents: 'read',
        'pull-requests': 'write',
        issues: 'read',
        deployments: 'read',
        actions: 'read',
        checks: 'read',
      },
      'auto-merge': {
        contents: 'write',
        'pull-requests': 'write',
        issues: 'read',
        checks: 'read',
        actions: 'read',
      },
      report: {
        contents: 'read',
        issues: 'write',
        deployments: 'read',
        actions: 'read',
      },
      remind: {
        contents: 'read',
        issues: 'write',
        'pull-requests': 'read',
        deployments: 'read',
      },
    };
    for (const { file, job, ref, path } of cases) {
      const wf = loadWorkflow(file);
      expect(wf.permissions, file).toEqual({});
      expect(wf.jobs[job].permissions, `${file}/${job}`).toEqual(
        expectedPermissions[job as keyof typeof expectedPermissions],
      );
      expect(checkoutTargets(wf.jobs[job]), `${file}/${job}`).toEqual([
        { ref, path },
      ]);
    }
  });

  it('skill synchronization allows candidate artifacts but isolates preparation and trusted write operations', () => {
    const wf = loadWorkflow('dependabot-skill-sync.yml');
    const prepare = wf.jobs['prepare-skill-sync'];
    const apply = wf.jobs['apply-skill-sync'];
    expect(wf.permissions).toEqual({});
    expect(prepare.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(apply.permissions).toEqual({
      contents: 'write',
      'pull-requests': 'read',
      checks: 'read',
    });
    const checkouts = [
      { ref: ghaExpr('github.event.repository.default_branch'), path: '.base' },
      { ref: ghaExpr('github.event.pull_request.head.sha'), path: '.pr' },
    ];
    expect(checkoutTargets(prepare)).toEqual(checkouts);
    expect(checkoutTargets(apply)).toEqual(checkouts);
    expect(
      actionSteps(prepare, 'pnpm/action-setup').map(
        (step) => step.with?.package_json_file,
      ),
    ).toEqual(['.base/package.json']);
    expect(
      prepare.steps?.filter((step) => step.run).map((step) => step.run?.trim()),
    ).toEqual([
      'node .base/scripts/dependabot-fetch.mjs --pr "$PR_NUMBER" --mode skill-sync',
      'pnpm --dir .pr install --frozen-lockfile --ignore-scripts --ignore-pnpmfile',
      'node .base/scripts/prepare-skill-sync.mjs',
    ]);
    expect(
      apply.steps?.filter((step) => step.run).map((step) => step.run?.trim()),
    ).toEqual(['node .base/scripts/apply-skill-sync.mjs']);
    expect(apply.needs).toBe('prepare-skill-sync');
    expect(
      actionSteps(prepare, 'actions/upload-artifact').map(
        (step) => step.with?.name,
      ),
    ).toEqual(['skill-sync-bundle']);
    expect(
      actionSteps(apply, 'actions/download-artifact').map(
        (step) => step.with?.name,
      ),
    ).toEqual(['skill-sync-bundle']);
    expect(
      apply.steps?.find((step) => step.run?.includes('apply-skill-sync.mjs'))
        ?.env,
    ).toMatchObject({
      BUNDLE_PATH: '.bundle/skill-sync-bundle.json',
      PR_DIR: '.pr',
      EXPECTED_TARGET_PACKAGES: ghaExpr(
        'needs.prepare-skill-sync.outputs.synced_packages',
      ),
    });
  });

  it('deploy workflows upload and download artifacts via non-hidden directories and pass BUNDLE_DIR', () => {
    const workflows = [
      { file: 'deploy-production.yml', deployStepId: 'deploy' },
      { file: 'deploy-production-manual.yml', deployStepId: 'execute' },
    ];
    expect(workflows.length).toBe(2);

    for (const { file, deployStepId } of workflows) {
      const wf = loadWorkflow(file);
      const buildSteps = wf.jobs['verify-and-build'].steps ?? [];
      const manifestStep = buildSteps.find((s) => s.id === 'manifest');
      expect(manifestStep).toBeDefined();
      expect(manifestStep?.env?.DIST_DIR).toBe('deploy-artifact/dist');
      expect(manifestStep?.env?.MANIFEST_OUT).toBe(
        'deploy-artifact/deploy-manifest.json',
      );
      expect(manifestStep?.run).toContain('mkdir -p deploy-artifact');
      expect(manifestStep?.run).toContain(
        'cp -R .target/dist deploy-artifact/dist',
      );

      const uploadStep = buildSteps.find(
        (s) =>
          typeof s.uses === 'string' &&
          s.uses.startsWith('actions/upload-artifact@'),
      );
      expect(uploadStep).toBeDefined();
      const uploadPath = String(uploadStep?.with?.path ?? '');
      expect(uploadPath).toBe('deploy-artifact');
      expect(uploadPath.startsWith('.')).toBe(false);

      const deploySteps = wf.jobs.deploy.steps ?? [];
      const downloadStep = deploySteps.find(
        (s) =>
          typeof s.uses === 'string' &&
          s.uses.startsWith('actions/download-artifact@'),
      );
      expect(downloadStep).toBeDefined();
      expect(downloadStep?.with?.path).toBe('deploy-bundle');

      const runStep = deploySteps.find((s) => s.id === deployStepId);
      expect(runStep).toBeDefined();
      expect(runStep?.env?.BUNDLE_DIR).toBe('deploy-bundle');
    }
  });

  it('deploy-production-manual.yml accepts target_deployment_id for single-target reconcile and passes SITE_URL to rollback', () => {
    const wf = loadWorkflow('deploy-production-manual.yml');
    const triggers = getTriggers(wf);
    const targetInput =
      triggers.workflow_dispatch?.inputs?.target_deployment_id;
    expect(targetInput).toBeDefined();
    expect(targetInput?.type).toBe('string');
    expect(targetInput?.required).toBe(false);
    expect(targetInput?.default).toBe('');

    const executeStep = (wf.jobs.deploy.steps ?? []).find(
      (s) => s.id === 'execute',
    );
    expect(executeStep).toBeDefined();
    expect(triggers.workflow_dispatch?.inputs?.recovery_kind).toMatchObject({
      type: 'choice',
      default: 'standard',
      options: ['standard', 'exclude-failed', 'missing-run', 'duplicate'],
    });
    expect(executeStep?.env?.RECOVERY_KIND).toBe(
      ghaExpr('inputs.recovery_kind'),
    );
    expect(executeStep?.env?.TARGET_DEPLOYMENT_ID).toBe(
      ghaExpr('inputs.target_deployment_id'),
    );
    expect(executeStep?.env?.SITE_URL).toBe(ghaExpr('vars.SITE_URL'));
  });

  it('deploy-production-manual.yml gates deploy job with !cancelled() instead of always()', () => {
    const wf = loadWorkflow('deploy-production-manual.yml');
    const deployIf = String(wf.jobs.deploy.if ?? '');

    expect(deployIf).toContain('!cancelled()');
    expect(deployIf).not.toContain('always()');
    expect(deployIf).toContain("needs.verify-and-build.result == 'success'");
    expect(deployIf).toContain(
      "needs.verify-and-build.outputs.should_deploy == 'true'",
    );
    expect(deployIf).toContain("inputs.mode == 'rollback'");
    expect(deployIf).toContain("inputs.mode == 'seed-baseline'");
    expect(deployIf).toContain("inputs.mode == 'reconcile'");
  });

  it('limits the seven-day cooldown to Actions and the deployment tool', () => {
    const config = parseYamlSafe(
      readFileSync('.github/dependabot.yml', 'utf8'),
    ) as {
      updates: Array<{
        'package-ecosystem': string;
        directory: string;
        cooldown?: unknown;
      }>;
    };
    const pkg = JSON.parse(
      readFileSync('tools/wrangler/package.json', 'utf-8'),
    );
    expect(pkg.devDependencies.wrangler).toMatch(/^\d+\.\d+\.\d+$/);
    expect(config.updates).toHaveLength(3);
    expect(
      config.updates.map((update) => [
        update['package-ecosystem'],
        update.directory,
        update.cooldown,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ['github-actions', '/', { 'default-days': 7 }],
        ['npm', '/tools/wrangler', { 'default-days': 7 }],
        ['npm', '/', undefined],
      ]),
    );
  });

  it('restricts automatic evaluation to non-draft same-repository Dependabot PRs', () => {
    const job = loadWorkflow('dependabot-auto-merge.yml').jobs['auto-merge'];
    expect(job.if?.replace(/\s+/g, ' ').trim()).toBe(
      "github.event_name == 'workflow_dispatch' || " +
        "(github.event.pull_request.user.login == 'dependabot[bot]' && " +
        "github.event.pull_request.user.type == 'Bot' && " +
        'github.event.pull_request.head.repo.full_name == github.repository && ' +
        'github.event.pull_request.draft == false)',
    );
  });

  it('checks the manual build ref and passes the approved mode and legacy evidence', () => {
    const jobs = loadWorkflow('deploy-production-manual.yml').jobs;
    expect(jobs['verify-and-build'].if?.trim()).toBe(
      "github.ref == 'refs/heads/main' && (inputs.mode == 'catch-up' || inputs.mode == 'early-deploy')",
    );
    expect(
      jobs.deploy.steps?.find((step) => step.id === 'execute')?.env,
    ).toMatchObject({
      MODE: ghaExpr('inputs.mode'),
      LEGACY_BASELINE_BUILD_ID: ghaExpr('inputs.legacy_baseline_build_id'),
      DEPLOY_REASON: ghaExpr('inputs.reason'),
    });
  });

  it('requests reminders only after successful automatic deployment and serializes all senders', () => {
    const notify = loadWorkflow('deploy-production.yml').jobs[
      'notify-post-deploy'
    ];
    expect(notify.if?.replace(/\s+/g, ' ').trim()).toBe(
      "needs.verify-and-build.outputs.should_deploy == 'true' && " +
        "needs.deploy.result == 'success' && needs.deploy.outputs.outcome == 'success'",
    );
    expect(loadWorkflow('post-deploy-reminder.yml').concurrency).toEqual({
      group: 'post-deploy-reminder',
      'cancel-in-progress': false,
    });
  });

  it('dependabot-auto-merge.yml grants actions: read and supports emergency-stop dispatch mode', () => {
    const wf = loadWorkflow('dependabot-auto-merge.yml');
    const triggers = getTriggers(wf);
    const modeInput = triggers.workflow_dispatch?.inputs?.mode;
    const prInput = triggers.workflow_dispatch?.inputs?.pr_number;

    expect(wf.jobs['auto-merge'].permissions?.actions).toBe('read');
    expect(modeInput?.type).toBe('choice');
    expect(modeInput?.default).toBe('evaluate');
    expect(modeInput?.options).toEqual(['evaluate', 'emergency-stop']);
    expect(prInput?.required).toBe(false);

    expect(wf.concurrency?.group).toContain(
      'dependabot-auto-merge-emergency-stop',
    );
    expect(wf.concurrency?.group).toContain('dependabot-auto-merge-pr-');

    const runStep = (wf.jobs['auto-merge'].steps ?? []).find(
      (s) =>
        typeof s.run === 'string' &&
        s.run.includes('dependabot-auto-merge.mjs'),
    );
    expect(runStep).toBeDefined();
    expect(runStep?.env?.DEPENDABOT_MODE).toBe(
      ghaExpr("inputs.mode || 'evaluate'"),
    );
  });

  it('verify-and-build jobs request actions: read to inspect same-repo evidence runs', () => {
    const files = ['deploy-production.yml', 'deploy-production-manual.yml'];
    expect(files.length).toBe(2);

    for (const file of files) {
      const wf = loadWorkflow(file);
      expect(wf.jobs['verify-and-build'].permissions?.actions).toBe('read');
    }
  });

  it('release-hold-status.yml re-checks stop confirmation on workflow_run completion and workflow_dispatch', () => {
    const wf = loadWorkflow('release-hold-status.yml');
    const triggers = getTriggers(wf);

    expect('workflow_dispatch' in triggers).toBe(true);
    expect(triggers.workflow_run).toEqual({
      workflows: ['Deploy Production', 'Deploy Production (Manual Operations)'],
      types: ['completed'],
    });

    const reportIf = String(wf.jobs.report.if ?? '');
    expect(reportIf.trim()).toMatch(
      /^github\.event_name == 'workflow_dispatch'\s*\|\|/,
    );
    expect(reportIf).toContain("github.event_name == 'workflow_run'");
    expect(reportIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(reportIf).toContain("github.event_name == 'issues'");

    const reportStep = (wf.jobs.report.steps ?? []).find(
      (s) => typeof s.run === 'string' && s.run.includes('hold-status'),
    );
    expect(reportStep).toBeDefined();
    expect(reportStep?.env?.HOLD_STATUS_TRIGGER).toBe(
      ghaExpr('github.event_name'),
    );
    expect(reportStep?.env?.TRIGGER_WORKFLOW_RUN_ID).toBe(
      ghaExpr('github.event.workflow_run.id'),
    );
  });

  it('pr-verification.yml routes explicit pr_number dispatch and serializes both writers', () => {
    const wf = loadWorkflow('pr-verification.yml');
    const checkPr = wf.jobs['check-pr'];
    const checkAll = wf.jobs['check-all'];
    const checkPrIf = String(checkPr.if ?? '');
    const checkAllIf = String(checkAll.if ?? '');
    const prNumberExpr = ghaExpr(
      'github.event.pull_request.number || github.event.issue.number || inputs.pr_number',
    );

    expect(checkPrIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(checkPrIf).toContain("inputs.pr_number != ''");
    const events = getTriggers(wf);
    expect(events.workflow_run).toEqual({
      workflows: [
        'CI',
        'Deploy Production',
        'Deploy Production (Manual Operations)',
      ],
      types: ['completed'],
    });
    expect(events.issues?.types).toEqual(['closed', 'reopened']);
    expect('deployment_status' in events).toBe(false);
    expect(checkAllIf).not.toContain('github.event.deployment');
    expect(checkAllIf).toContain("github.event_name == 'workflow_run'");
    expect(checkAllIf).toContain('vars.RELEASE_HOLD_ISSUE_NUMBER');
    expect(wf.concurrency).toEqual({
      group: 'pr-verification',
      queue: 'max',
      'cancel-in-progress': false,
    });
    expect(checkPr.env?.PR_NUMBER).toBe(prNumberExpr);

    expect(checkAllIf).toContain("github.event_name == 'push'");
    expect(checkAllIf).toContain("github.event_name == 'schedule'");
    expect(checkAllIf).toContain("inputs.pr_number == ''");
  });

  it('notifies after successful manual operations even when the build was skipped', () => {
    const wf = loadWorkflow('deploy-production-manual.yml');
    const notify = wf.jobs['notify-post-deploy'];
    expect(notify.needs).toBe('deploy');
    expect(String(notify.if).replace(/\s+/g, ' ').trim()).toBe(
      "!cancelled() && needs.deploy.result == 'success' && " +
        "(needs.deploy.outputs.outcome == 'success' || " +
        "needs.deploy.outputs.outcome == 'success_live_unverified') && " +
        "inputs.mode != 'seed-baseline'",
    );
  });
});
