import { useEffect, useMemo, useRef, useState } from 'react'
import { Clock, Copy, FileText, Plus, RefreshCw, Rocket, RotateCcw, Square, Trash2 } from 'lucide-react'
import { api, GrabJobView } from '../../api'
import { useApp } from '../../app/store'
import { fmtAgo, fmtTime } from '../../lib/format'
import { copyText, errMsg, useAsync, useInterval, useNow } from '../../lib/hooks'
import { href, Route, setQuery } from '../../lib/router'
import { Badge, BulkBar, Copyable, EmptyState, ErrorBanner, KV, PageHeader, SearchInput } from '../../ui/bits'
import { Column, DataTable } from '../../ui/DataTable'
import { MenuItem } from '../../ui/Menu'
import { ConfirmDialog, Drawer } from '../../ui/overlay'
import { useToast } from '../../ui/toast'
import { CreateGrabDrawer } from './CreateGrabDrawer'

type Status = GrabJobView['status']
const STATUS: Record<Status, { label: string; tone: 'info' | 'good' | 'bad' | 'neutral' }> = {
  RUNNING: { label: '运行中', tone: 'info' },
  SUCCEEDED: { label: '已成功', tone: 'good' },
  FAILED: { label: '失败', tone: 'bad' },
  STOPPED: { label: '已停止', tone: 'neutral' },
}

function JobStatus({ job }: { job: GrabJobView }) {
  const s = STATUS[job.status]
  return (
    <Badge tone={s.tone} dot pulse={job.status === 'RUNNING'}>
      {s.label}
    </Badge>
  )
}

function Countdown({ at, now }: { at?: string | null; now: number }) {
  if (!at) return <span className="text-ink-3">—</span>
  const s = Math.max(0, Math.ceil((new Date(at).getTime() - now) / 1000))
  return (
    <span className="mono inline-flex items-center gap-1 text-ink-2">
      <Clock className="h-3 w-3" />
      {s > 0 ? `${s}s` : '请求中'}
    </span>
  )
}

export function GrabberPage({ route }: { route: Route }) {
  const app = useApp()
  const toast = useToast()
  const now = useNow()
  const q = route.query.get('q') ?? ''
  const [filter, setFilter] = useState<'ALL' | Status>('ALL')
  const [selected, setSelected] = useState<string[]>([])
  const [logJobId, setLogJobId] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<GrabJobView[] | null>(null)

  const createOpen = route.query.get('create') === '1'
  const createIds = route.query.get('accounts')?.split(',').filter(Boolean)

  const { data, loading, error, reload } = useAsync(() => api.listGrabJobs(), [])
  useInterval(() => reload(true), 4000)
  const jobs = useMemo(() => data ?? [], [data])

  const counts = useMemo(() => {
    const c: Record<string, number> = { ALL: jobs.length, RUNNING: 0, SUCCEEDED: 0, FAILED: 0, STOPPED: 0 }
    for (const j of jobs) c[j.status]++
    return c
  }, [jobs])

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase()
    return jobs.filter((j) => {
      if (filter !== 'ALL' && j.status !== filter) return false
      if (!app.scopedIds.includes(j.account_id)) return false
      if (!term) return true
      return `${j.display_name} ${j.account_name} ${j.region} ${j.shape} ${j.public_ip ?? ''}`.toLowerCase().includes(term)
    })
  }, [jobs, filter, q, app.scopedIds])

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn()
      toast(ok)
      reload(true)
    } catch (e) {
      toast(errMsg(e), { isErr: true })
    }
  }

  const stop = (list: GrabJobView[]) =>
    run(() => Promise.all(list.map((j) => api.stopGrabJob(j.id))), list.length === 1 ? '任务已停止' : `已停止 ${list.length} 个任务`)

  const restart = (j: GrabJobView) =>
    run(
      () =>
        j.request
          ? api.rerunGrabJob(j.id)
          : api.startGrabJob({
              account_id: j.account_id,
              display_name: j.display_name,
              shape: j.shape,
              ocpus: j.ocpus,
              memory_in_gbs: j.memory_in_gbs,
              boot_volume_gb: j.boot_volume_gb,
              interval_sec: j.interval_sec,
              os_filter: 'Canonical Ubuntu',
            }),
      `已为 ${j.account_name} 重新开始抢机`,
    )

  const remove = (list: GrabJobView[]) =>
    run(() => Promise.all(list.map((j) => api.deleteGrabJob(j.id))), list.length === 1 ? '已删除任务记录' : `已删除 ${list.length} 条任务记录`)

  const menu = (j: GrabJobView): MenuItem[] => [
    { label: '查看日志', icon: FileText, onSelect: () => setLogJobId(j.id) },
    ...(j.public_ip ? [{ label: '复制 IP', icon: Copy, onSelect: () => copyText(j.public_ip!).then(() => toast('已复制 IP')) }] : []),
    'sep',
    j.status === 'RUNNING'
      ? { label: '停止任务', icon: Square, onSelect: () => stop([j]) }
      : { label: '重新开始', icon: RotateCcw, disabled: j.status === 'SUCCEEDED', onSelect: () => restart(j) },
    { label: '删除记录', icon: Trash2, danger: true, disabled: j.status === 'RUNNING', onSelect: () => setConfirmDelete([j]) },
  ]

  const columns: Column<GrabJobView>[] = [
    {
      id: 'name',
      header: '任务',
      lock: true,
      sortValue: (j) => j.display_name,
      cell: (j) => (
        <div className="min-w-0">
          <button type="button" className="link block max-w-[220px] truncate text-left" onClick={() => setLogJobId(j.id)}>
            {j.display_name}
          </button>
          <a href={href(`/identity/accounts/${encodeURIComponent(j.account_id)}`)} className="block max-w-[220px] truncate text-[12px] text-ink-3 hover:underline">
            {j.account_name}
          </a>
        </div>
      ),
    },
    { id: 'status', header: '状态', sortValue: (j) => j.status, cell: (j) => <JobStatus job={j} /> },
    { id: 'region', header: '区域', sortValue: (j) => j.region, cell: (j) => <span className="text-ink-2">{j.region}</span> },
    {
      id: 'spec',
      header: '规格',
      sortValue: (j) => j.ocpus,
      cell: (j) => (
        <span className="whitespace-nowrap">
          {j.ocpus}C / {j.memory_in_gbs}G
          {j.mode === 'resize' && j.target_ocpus != null ? (
            <>
              {' '}→ {j.target_ocpus}C / {j.target_memory_in_gbs}G{' '}
              <Badge tone="neutral">{j.status !== 'RUNNING' ? '升降配' : j.phase === 'launch' ? '先抢小规格' : '升配中'}</Badge>
            </>
          ) : (
            <span className="text-ink-3"> · {j.boot_volume_gb}GB</span>
          )}
        </span>
      ),
    },
    { id: 'attempts', header: '尝试次数', align: 'right', sortValue: (j) => j.attempts, cell: (j) => <span className="mono">{j.attempts}</span> },
    {
      id: 'next',
      header: '下次重试',
      cell: (j) => (j.status === 'RUNNING' ? <Countdown at={j.next_retry_at} now={now} /> : <span className="text-ink-3">—</span>),
    },
    {
      id: 'result',
      header: '结果 / 最近日志',
      cell: (j) =>
        j.public_ip ? (
          <Copyable value={j.public_ip} label="IP" />
        ) : (
          <span className={`mono block max-w-[320px] truncate ${j.status === 'FAILED' ? 'text-bad' : 'text-ink-3'}`} title={j.last_error || j.logs[j.logs.length - 1]}>
            {j.last_error || j.logs[j.logs.length - 1] || '—'}
          </span>
        ),
    },
    {
      id: 'started',
      header: '开始于',
      sortValue: (j) => j.started_at,
      cell: (j) => (
        <span className="text-ink-2" title={fmtTime(j.started_at)}>
          {fmtAgo(j.started_at, now)}
        </span>
      ),
    },
    { id: 'interval', header: '间隔', hidden: true, align: 'right', sortValue: (j) => j.interval_sec, cell: (j) => `${j.interval_sec}s` },
  ]

  const selectedJobs = filtered.filter((j) => selected.includes(j.id))
  const logJob = jobs.find((j) => j.id === logJobId) ?? null

  return (
    <>
      <PageHeader
        icon={Rocket}
        title="抢机任务"
        description="Always Free 资源经常缺货，任务会在后台持续重试直到创建成功，成功后推送通知。页面关闭不影响任务运行。"
        actions={
          <>
            <button className="btn" onClick={() => reload()} disabled={loading}>
              <RefreshCw className={loading ? 'animate-spin' : ''} /> 刷新
            </button>
            <button className="btn btn-primary" onClick={() => setQuery({ create: '1' })}>
              <Plus /> 创建抢机任务
            </button>
          </>
        }
      />

      {error && <ErrorBanner error={error} onRetry={() => reload()} />}

      {!loading && jobs.length === 0 ? (
        <EmptyState
          icon={Rocket}
          title="还没有抢机任务"
          action={
            <button className="btn btn-primary" onClick={() => setQuery({ create: '1' })}>
              <Plus /> 创建抢机任务
            </button>
          }
        >
          一次可以给多个账号同时开抢，任务会持久化保存，面板重启后自动恢复。
        </EmptyState>
      ) : (
        <DataTable
          storageKey="grab-jobs"
          rows={filtered}
          columns={columns}
          rowKey={(j) => j.id}
          loading={loading}
          selectable
          selected={selected}
          onSelect={setSelected}
          rowMenu={menu}
          onRowClick={(j) => setLogJobId(j.id)}
          activeKey={logJobId}
          defaultSort={{ id: 'started', dir: -1 }}
          toolbar={
            <>
              <div className="seg" role="group" aria-label="按状态筛选">
                {(['ALL', 'RUNNING', 'SUCCEEDED', 'FAILED', 'STOPPED'] as const).map((s) => (
                  <button key={s} type="button" aria-pressed={filter === s} onClick={() => setFilter(s)}>
                    {s === 'ALL' ? '全部' : STATUS[s].label}
                    <span className="ml-1 text-ink-3">{counts[s]}</span>
                  </button>
                ))}
              </div>
              <SearchInput value={q} onChange={(v) => setQuery({ q: v })} placeholder="名称、账号、区域、IP…" width={220} />
              <BulkBar count={selectedJobs.length} onClear={() => setSelected([])}>
                <button className="btn btn-sm" onClick={() => stop(selectedJobs.filter((j) => j.status === 'RUNNING'))}>
                  <Square /> 停止
                </button>
                <button className="btn btn-sm btn-danger-ghost" onClick={() => setConfirmDelete(selectedJobs.filter((j) => j.status !== 'RUNNING'))}>
                  <Trash2 /> 删除记录
                </button>
              </BulkBar>
            </>
          }
        />
      )}

      <Drawer
        open={Boolean(logJob)}
        onClose={() => setLogJobId(null)}
        width={640}
        title={logJob?.display_name ?? ''}
        description={logJob ? `${logJob.account_name} · ${logJob.region}` : undefined}
        footer={
          logJob && (
            <>
              {logJob.status === 'RUNNING' ? (
                <button className="btn" onClick={() => stop([logJob])}>
                  <Square /> 停止任务
                </button>
              ) : (
                <>
                  <button className="btn btn-danger-ghost" onClick={() => setConfirmDelete([logJob])}>
                    <Trash2 /> 删除记录
                  </button>
                  {logJob.status !== 'SUCCEEDED' && (
                    <button className="btn btn-primary" onClick={() => restart(logJob)}>
                      <RotateCcw /> 重新开始
                    </button>
                  )}
                </>
              )}
            </>
          )
        }
      >
        {logJob && <JobDetail job={logJob} now={now} />}
      </Drawer>

      <CreateGrabDrawer open={createOpen} initialIds={createIds} onClose={() => setQuery({ create: null, accounts: null })} onCreated={() => reload(true)} />

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title="删除任务记录"
        description={confirmDelete && `将删除 ${confirmDelete.length} 条已结束的任务记录（不影响已创建的实例）。`}
        tone="danger"
        confirmLabel="删除"
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => {
          if (confirmDelete?.length) remove(confirmDelete)
          if (confirmDelete?.some((j) => j.id === logJobId)) setLogJobId(null)
          setConfirmDelete(null)
          setSelected([])
        }}
      />
    </>
  )
}

function JobDetail({ job, now }: { job: GrabJobView; now: number }) {
  const logRef = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)

  useEffect(() => {
    if (follow && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [job.logs.length, follow])

  return (
    <div className="space-y-5">
      <KV
        items={[
          { k: '状态', v: <JobStatus job={job} /> },
          { k: '尝试次数', v: job.attempts },
          { k: '规格', v: `${job.shape} · ${job.ocpus}C / ${job.memory_in_gbs}G` },
          { k: '引导卷', v: `${job.boot_volume_gb} GB` },
          { k: '重试间隔', v: `${job.interval_sec} 秒` },
          { k: '下次重试', v: job.status === 'RUNNING' ? <Countdown at={job.next_retry_at} now={now} /> : '—' },
          { k: '开始时间', v: fmtTime(job.started_at) },
          { k: '公网 IP', v: <Copyable value={job.public_ip} label="IP" /> },
          ...(job.created_instance_id ? [{ k: '实例', v: <a className="link" href={href(`/compute/instances/${encodeURIComponent(job.account_id)}/${encodeURIComponent(job.created_instance_id)}`)}>查看实例</a> }] : []),
        ]}
      />
      {job.last_error && <div className="rounded-md bg-bad-soft px-3 py-2 text-[12px] break-words text-bad">{job.last_error}</div>}
      <div>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-[13px] font-semibold">
            运行日志 <span className="font-normal text-ink-3">（{job.logs.length} 行）</span>
          </h3>
          <label className="flex items-center gap-1.5 text-[12px] text-ink-3">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> 自动滚动到底部
          </label>
        </div>
        <div
          ref={logRef}
          className="mono h-[380px] overflow-y-auto rounded-lg border border-line bg-[#0d1016] p-3 text-[12px] leading-relaxed text-[#c9d1d9]"
        >
          {job.logs.length === 0 ? <span className="text-[#6e7681]">暂无日志</span> : job.logs.map((l, i) => <div key={i} className="break-all whitespace-pre-wrap">{l}</div>)}
        </div>
      </div>
    </div>
  )
}
