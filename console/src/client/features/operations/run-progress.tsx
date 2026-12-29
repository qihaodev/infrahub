import type { Phase } from '@infrahub/infra';
import { CircleCheck, CircleMinus, CircleX, LoaderCircle } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BackupAction, Job, StageEvent, StageResult } from '../../../shared/operations.ts';
import { AnsibleOutput } from './ansible-output.tsx';

const actions = {
  check: '预检主机环境',
  bootstrap: '准备主机环境',
  'dependency-check': '检查外部依赖',
  deploy: '部署并验证',
  backup: '备份',
  'backup-pull': '下载备份',
  'restore-check': '检查恢复条件',
  restore: '恢复',
};

export function phaseLabel(phase: Pick<Phase, 'operation' | 'service'>): string {
  const action = actions[phase.operation];
  return phase.service ? `${action} ${phase.service}` : action;
}

const failureColor = 'text-[color:light-dark(#b42318,#fda4af)]';
const outcomes = {
  running: { icon: LoaderCircle, color: 'text-accent motion-safe:animate-spin' },
  ok: { icon: CircleCheck, label: '成功', color: 'text-accent' },
  failed: { icon: CircleX, label: '失败', color: failureColor },
  'not-run': { icon: CircleMinus, label: '未执行', color: 'text-secondary' },
};
const statusLabels = {
  check: { running: '正在预检', ok: '预检通过', failed: '预检失败' },
  bootstrap: { running: '正在初始化', ok: '初始化完成', failed: '初始化失败' },
  deploy: { running: '正在部署', ok: '部署完成', failed: '部署失败' },
  backup: { running: '正在备份', ok: '备份完成', failed: '备份失败' },
  'backup-pull': { running: '正在下载备份', ok: '下载完成', failed: '下载失败' },
  restore: { running: '正在恢复', ok: '恢复完成', failed: '恢复失败' },
};

export function instanceName({ instance }: Pick<BackupAction, 'instance'>) {
  return `${instance.service}@${instance.target}`;
}

const risks = {
  backup: '仅备份所选实例，不含依赖。部分服务会短暂停机。请另行下载，避免整机丢失时无法恢复。',
  'backup-pull': '增量下载该实例的全部快照。归档可能包含凭据和私钥，未额外加密，请妥善保管。',
  restore: '恢复可能更新依赖实例的关联记录。失败不会自动回滚。',
};

export function BackupSummary({
  command,
  dependencies,
}: {
  command: BackupAction;
  dependencies?: string[];
}) {
  const migrating =
    command.kind === 'restore' && instanceName(command.source) !== instanceName(command);
  return (
    <div className="space-y-2 wrap-anywhere">
      <h3 className="font-semibold">
        {migrating ? '迁移到' : actions[command.kind]} · {instanceName(command)}
      </h3>
      {command.kind === 'restore' && (
        <>
          <p>快照来源：{instanceName(command.source)}</p>
          <p>
            本地快照 ID：{command.source.id} · {command.replace ? '停机替换' : '拒绝覆盖'}
          </p>
        </>
      )}
      {!!dependencies?.length && <p>涉及依赖：{dependencies.join('、')}</p>}
      <p className="rounded-lg bg-amber-500/10 p-3 leading-relaxed">
        {migrating &&
          '迁移可能复用原身份，不会停止源实例或同步快照后的写入。请先暂停写入，核对目标依赖。'}
        {command.kind === 'restore' &&
          command.replace &&
          '将停止并替换已有实例，快照后的写入不会同步。'}
        {risks[command.kind]}
      </p>
    </div>
  );
}

export function RunProgress({ job }: { job: Job }) {
  const running = job.status === 'running';
  const { icon: Icon, color } = outcomes[job.status];
  const stage = running && job.events.at(-1)?.event;
  return (
    <div className="min-w-0 space-y-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <h3 role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 font-semibold">
          <Icon className={`size-4 ${color}`} />
          {statusLabels[job.command.kind][job.status]}
          {stage && stage.type === 'started' && (
            <span className="text-xs font-normal text-secondary">{phaseLabel(stage.phase)}</span>
          )}
        </h3>
        <Elapsed job={job} />
      </div>
      <p className="text-secondary">
        {clock.format(job.started)} 开始 · {job.plan.targets.length} 台目标主机
        {'filters' in job.command && ` · ${job.command.filters.service ?? '全部服务'}`}
      </p>
      {'instance' in job.command && (
        <BackupSummary command={job.command} dependencies={job.dependencies} />
      )}
      {job.downloaded !== undefined && <p>新增下载 {job.downloaded} 份快照</p>}
      {job.error && (
        <p
          role="alert"
          className={`rounded-lg bg-red-500/10 px-3 py-2 whitespace-pre-wrap ${failureColor}`}
        >
          {job.error}
        </p>
      )}
      <EventLog job={job} />
      <AnsibleOutput jobId={job.id} failed={job.status === 'failed'} />
      {!running && <Results rows={job.rows} />}
    </div>
  );
}

function Elapsed({ job }: { job: Job }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (job.status !== 'running') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [job.status]);
  const seconds = Math.max(0, Math.floor(((job.ended ?? now) - job.started) / 1000));
  return (
    <span className="shrink-0 text-xs text-secondary tabular-nums">
      耗时 {seconds >= 60 && `${Math.floor(seconds / 60)} 分 `}
      {seconds % 60} 秒
    </span>
  );
}

const clock = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hour12: false });

function EventLog({ job }: { job: Job }) {
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const node = log.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [job.events]);

  return (
    <div
      ref={log}
      role="log"
      aria-label="执行日志"
      tabIndex={0}
      onScroll={({ currentTarget: node }) => {
        following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 8;
      }}
      className="max-h-64 overflow-y-auto rounded-lg border bg-muted px-3 py-2 text-[13px] leading-6 focus-visible:outline-accent"
    >
      {!job.events.length && (
        <p className="text-secondary">
          {job.status === 'running' ? '等待执行日志…' : '暂无执行日志'}
        </p>
      )}
      {job.events.map(({ time, event }, index) => (
        <div key={index} className="flex items-baseline gap-3">
          <time className="shrink-0 font-mono text-xs text-secondary">{clock.format(time)}</time>
          <LogMessage event={event} />
        </div>
      ))}
    </div>
  );
}

function LogMessage({ event }: { event: StageEvent }) {
  switch (event.type) {
    case 'started':
      return (
        <span className="font-medium">
          开始 · {phaseLabel(event.phase)}
          <span className="ml-2 font-normal text-secondary">{event.phase.targets.join('、')}</span>
        </span>
      );
    case 'finished':
      return event.status === 'ok' ? (
        <span className="text-accent">完成 · {phaseLabel(event.phase)}</span>
      ) : (
        <span className={failureColor}>失败 · {phaseLabel(event.phase)}</span>
      );
  }
}

function Results({ rows }: { rows: StageResult[] }) {
  if (!rows.length) return <p className="text-secondary">未收到主机结果，执行可能已中断。</p>;
  const hosts = Map.groupBy(rows, (row) => row.host);
  return (
    <section className="space-y-2">
      <h3 className="pt-1 font-semibold">主机结果</h3>
      {[...hosts].map(([host, stages]) => (
        <div key={host} className="overflow-hidden rounded-lg border">
          <h4 className="bg-muted px-3 py-2 font-medium">{host}</h4>
          <ul className="divide-y px-3">
            {stages.map((row) => (
              <StageRow key={`${row.operation}:${row.service}`} row={row} />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

const reasons = {
  preflight: '主机预检未通过',
  dependency: '依赖检查或部署未通过',
  host: '此主机的前序阶段失败',
  cancelled: '执行已取消',
};

function StageRow({ row }: { row: StageResult }) {
  const { icon: Icon, label, color } = outcomes[row.status];
  const pending = row.pending?.map((item) => item.trim()).filter(Boolean);
  const { changed } = row;
  return (
    <li className="space-y-1 py-2 text-[13px]">
      <div className="flex items-baseline justify-between gap-2">
        <span>{phaseLabel(row)}</span>
        <span className={`inline-flex shrink-0 items-center gap-1 text-xs font-medium ${color}`}>
          <Icon className="size-3.5" />
          {label}
        </span>
      </div>
      {row.reason && <p className="text-xs text-secondary">{reasons[row.reason]}</p>}
      {pending && pending.length > 0 && (
        <p className="text-xs text-secondary">预检时待准备：{pending.join('、')}</p>
      )}
      {changed !== undefined && (
        <p className="text-xs text-secondary">{changed ? '已应用变更' : '无变更'}</p>
      )}
      {row.backupId && <p className="wrap-anywhere">快照 ID：{row.backupId}</p>}
      {row.retainedPath && <p className="wrap-anywhere">远端保留目录：{row.retainedPath}</p>}
      {(row.operation === 'deploy' || row.operation === 'restore') && row.status === 'failed' && (
        <p className={`text-xs ${failureColor}`}>服务可能中断，请核实运行状态。</p>
      )}
    </li>
  );
}
