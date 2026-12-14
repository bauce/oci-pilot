import { ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpCircle, ExternalLink, History, Loader2, RefreshCw, Undo2, X } from 'lucide-react'
import { api, UpdateInfo } from '../../api'
import { errMsg } from '../../lib/hooks'
import { fmtAgo, fmtTime } from '../../lib/format'
import { href, navigate } from '../../lib/router'
import { Badge, CopyButton, Section } from '../../ui/bits'
import { ConfirmDialog } from '../../ui/overlay'
import { useToast } from '../../ui/toast'

const INSTALL_URL = 'https://raw.githubusercontent.com/xirichuyi/oci-pilot/main/install.sh'
const DOCKER_UPGRADE = `curl -fsSL ${INSTALL_URL} | bash -s -- upgrade`
const SOURCE_UPGRADE = 'git pull && (cd web && npm ci && npm run build) && cargo build --release && systemctl restart oci-pilot'
const DISMISS_KEY = 'oci-pilot-update-dismissed'
const FINAL = ['upgraded', 'up_to_date', 'rolled_back', 'failed']

const RESULT: Record<string, { label: string; tone: 'good' | 'warn' | 'bad' | 'neutral' | 'info' }> = {
  installed: { label: '已安装', tone: 'neutral' },
  running: { label: '升级中', tone: 'info' },
  restarting: { label: '重启中', tone: 'info' },
  upgraded: { label: '升级成功', tone: 'good' },
  up_to_date: { label: '已是最新', tone: 'good' },
  rolled_back: { label: '失败已回滚', tone: 'warn' },
  failed: { label: '升级失败', tone: 'bad' },
}

/** Shared by the banner, the sidebar and the settings section: one fetch on mount, refreshed every 30 min. */
export function useUpdateInfo() {
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  const reload = useCallback(() => api.getUpdate().then(setInfo).catch(() => {}), [])
  useEffect(() => {
    reload()
    const t = window.setInterval(reload, 30 * 60 * 1000)
    return () => window.clearInterval(t)
  }, [reload])
  return { info, setInfo, reload }
}

/** Thin bar above every page while a newer release exists (dismissible per version). */
export function UpdateBanner() {
  const { info } = useUpdateInfo()
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISS_KEY) ?? '')
  if (!info?.update_available || !info.latest || dismissed === info.latest.version) return null
  const v = info.latest.version
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[10px] border border-accent/40 bg-accent-soft px-4 py-2.5 text-[13px]">
      <ArrowUpCircle className="h-4 w-4 flex-none text-accent" />
      <span className="min-w-0 flex-1">
        <span className="font-medium">新版本 v{v} 已发布</span>
        <span className="text-ink-3">（当前 v{info.current}）</span>
      </span>
      <button className="btn btn-primary btn-sm" onClick={() => navigate('/settings/system')}>
        {info.helper ? '查看并升级' : '查看升级方法'}
      </button>
      <button
        className="btn btn-ghost btn-icon btn-sm"
        aria-label="这个版本不再提示"
        title="这个版本不再提示"
        onClick={() => {
          localStorage.setItem(DISMISS_KEY, v)
          setDismissed(v)
        }}
      >
        <X />
      </button>
    </div>
  )
}

/** Version at the bottom of the sidebar; a dot when a newer release exists. */
export function SidebarVersion({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { info } = useUpdateInfo()
  if (!info) return null
  const up = info.update_available && info.latest
  const title = up ? `当前 v${info.current}，新版本 v${info.latest!.version} 可升级` : `OCI Pilot v${info.current}${info.build !== 'dev' ? ` (${info.build.slice(0, 7)})` : ''}`
  return (
    <a
      href={href('/settings/system')}
      onClick={onNavigate}
      title={title}
      className={`flex h-10 flex-none items-center gap-2 border-t border-line text-[12px] text-ink-3 hover:text-ink ${collapsed ? 'justify-center' : 'px-4'}`}
    >
      {collapsed ? (
        <span className="relative font-mono text-[11px]">
          v{info.current.split('.').slice(0, 2).join('.')}
          {up && <span className="absolute -top-1 -right-2 h-1.5 w-1.5 rounded-full bg-accent" />}
        </span>
      ) : (
        <>
          <span className="font-mono">v{info.current}</span>
          {up ? (
            <span className="ml-auto flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
              <ArrowUpCircle className="h-3 w-3" /> v{info.latest!.version}
            </span>
          ) : (
            info.latest && <span className="ml-auto text-[11px]">已是最新</span>
          )}
        </>
      )}
    </a>
  )
}

/** Release notes: just enough Markdown for headings, lists, code, `inline` and **bold**. */
function inline(text: string) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? (
      <strong key={i}>{part.slice(2, -2)}</strong>
    ) : part.startsWith('`') && part.endsWith('`') ? (
      <code key={i} className="rounded bg-surface-3 px-1 font-mono text-[11.5px]">
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  )
}

function Notes({ md }: { md: string }) {
  const out: ReactNode[] = []
  const lines = md.replace(/\r/g, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (l.startsWith('```')) {
      const code: string[] = []
      while (++i < lines.length && !lines[i].startsWith('```')) code.push(lines[i])
      out.push(
        <pre key={i} className="my-1.5 overflow-x-auto rounded bg-surface-2 px-2.5 py-1.5 font-mono text-[11.5px]">
          {code.join('\n')}
        </pre>,
      )
    } else if (/^#{1,6} /.test(l)) {
      out.push(
        <div key={i} className="mt-2 font-semibold text-ink first:mt-0">
          {inline(l.replace(/^#+ /, ''))}
        </div>,
      )
    } else if (/^\s*[-*] /.test(l)) {
      out.push(
        <div key={i} className="flex gap-1.5 pl-1">
          <span className="text-ink-3">•</span>
          <span>{inline(l.replace(/^\s*[-*] /, ''))}</span>
        </div>,
      )
    } else if (l.trim()) {
      out.push(<p key={i}>{inline(l)}</p>)
    }
  }
  return <div className="space-y-1">{out}</div>
}

function Cmd({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2">
      <code className="min-w-0 flex-1 break-all font-mono text-[12px]">{text}</code>
      <CopyButton text={text} label="命令" />
    </div>
  )
}

type Phase = { kind: 'idle' } | { kind: 'waiting'; prevRun: string; since: number } | { kind: 'done'; result: string; message: string }

/** 「系统设置 → 版本与更新」 */
export function UpdateSection() {
  const toast = useToast()
  const { info, setInfo } = useUpdateInfo()
  const [checking, setChecking] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const timer = useRef<number | undefined>(undefined)

  // While an upgrade runs the container restarts: poll until the helper reports a new result.
  useEffect(() => {
    if (phase.kind !== 'waiting') return
    const tick = async () => {
      try {
        const r = await api.getUpdate()
        setInfo(r)
        const h = r.helper
        if (h && h.last_run !== phase.prevRun && FINAL.includes(h.last_result)) {
          setPhase({ kind: 'done', result: h.last_result, message: h.message })
          if (h.last_result === 'upgraded') {
            toast(h.message)
            window.setTimeout(() => window.location.reload(), 2500)
          }
          return
        }
      } catch {
        // panel restarting — keep waiting
      }
      if (Date.now() - phase.since > 8 * 60 * 1000) {
        setPhase({
          kind: 'done',
          result: 'failed',
          message:
            info?.helper?.kind === 'self'
              ? '等待超时：8 分钟内没有完成。在服务器上运行 journalctl -u <服务名> -n 50 查看日志'
              : '等待超时：升级助手 8 分钟内没有完成。在服务器上运行 bash /opt/oci-pilot/oci-pilot.sh status 查看情况',
        })
        return
      }
      timer.current = window.setTimeout(tick, 3000)
    }
    timer.current = window.setTimeout(tick, 3000)
    return () => window.clearTimeout(timer.current)
  }, [phase, setInfo, toast, info?.helper?.kind])

  const check = async () => {
    setChecking(true)
    try {
      const r = await api.checkUpdate()
      setInfo(r)
      if (r.check_error) toast(`检查失败：${r.check_error}`, { isErr: true })
      else toast(r.update_available ? `发现新版本 v${r.latest?.version}` : '已经是最新版本')
    } catch (e) {
      toast(errMsg(e), { isErr: true })
    } finally {
      setChecking(false)
    }
  }

  const apply = async () => {
    if (!info?.helper) return
    setBusy(true)
    try {
      const prevRun = info.helper.last_run
      const r = await api.applyUpdate()
      setInfo(r)
      setConfirm(false)
      setPhase({ kind: 'waiting', prevRun, since: Date.now() })
    } catch (e) {
      toast(errMsg(e), { isErr: true })
    } finally {
      setBusy(false)
    }
  }

  const [confirmRollback, setConfirmRollback] = useState(false)
  const rollback = async () => {
    if (!info?.helper) return
    setBusy(true)
    try {
      const prevRun = info.helper.last_run
      const r = await api.rollbackUpdate()
      setConfirmRollback(false)
      // The panel restarts right away; the poll below picks up the result.
      setInfo(r)
      setPhase({ kind: 'waiting', prevRun, since: Date.now() })
    } catch (e) {
      toast(errMsg(e), { isErr: true })
    } finally {
      setBusy(false)
    }
  }

  const toggleAuto = async (auto: boolean) => {
    try {
      setInfo(await api.setAutoUpdate(auto))
      toast(auto ? '已开启自动升级' : '已关闭自动升级')
    } catch (e) {
      toast(errMsg(e), { isErr: true })
    }
  }

  if (!info) return null
  const { latest, helper } = info
  const waiting = phase.kind === 'waiting' || helper?.last_result === 'running' || helper?.last_result === 'restarting' || helper?.pending
  const res = helper ? RESULT[helper.last_result] : undefined
  const self = helper?.kind === 'self'
  // Binary installs need the release's program package for this CPU.
  const noPackage = self && info.update_available && !helper?.package_ready

  return (
    <Section
      title={
        <span className="flex items-center gap-2">
          版本与更新 {info.update_available ? <Badge tone="info">有新版本</Badge> : latest ? <Badge tone="good">最新</Badge> : null}
        </span>
      }
      actions={
        <>
          <a className="btn btn-ghost btn-sm" href={info.releases_url ?? `https://github.com/${info.repo}/releases`} target="_blank" rel="noreferrer">
            <History /> 更新日志
          </a>
          <button className="btn btn-sm" onClick={check} disabled={checking || info.checks_disabled}>
            <RefreshCw className={checking ? 'animate-spin' : ''} /> 检查更新
          </button>
        </>
      }
    >
      <div className="grid gap-x-6 gap-y-1.5 text-[13px] sm:grid-cols-2">
        <div>
          <span className="mr-2 text-ink-3">当前版本</span>
          <span className="font-medium">v{info.current}</span>
          {info.build !== 'dev' && <span className="ml-1.5 font-mono text-[11.5px] text-ink-3">{info.build.slice(0, 7)}</span>}
        </div>
        <div>
          <span className="mr-2 text-ink-3">最新正式版</span>
          {latest ? (
            <a className="font-medium text-accent hover:underline" href={latest.url} target="_blank" rel="noreferrer">
              v{latest.version} <ExternalLink className="inline h-3 w-3" />
            </a>
          ) : (
            <span className="text-ink-3">{info.checks_disabled ? '已关闭检查' : info.check_error ? '检查失败' : '尚未检查'}</span>
          )}
        </div>
        <div>
          <span className="mr-2 text-ink-3">部署方式</span>
          {info.deploy === 'docker' ? 'Docker' : '程序直接运行'}
        </div>
        <div>
          <span className="mr-2 text-ink-3">上次检查</span>
          {info.checked_at ? fmtAgo(info.checked_at) : '—'}
          {info.check_error && <span className="ml-1.5 text-[12px] text-warn">（{info.check_error}）</span>}
        </div>
      </div>

      {info.update_available && latest?.notes && (
        <details className="mt-3 rounded-lg border border-line" open>
          <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">
            v{latest.version} 更新内容 <span className="font-normal text-ink-3">· {fmtTime(latest.published_at)}</span>
          </summary>
          <div className="max-h-72 overflow-y-auto border-t border-line px-3 py-2 text-[12.5px] leading-relaxed text-ink-2">
            <Notes md={latest.notes} />
          </div>
        </details>
      )}

      {phase.kind === 'waiting' && (
        <div className="mt-4 flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2.5 text-[13px]">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          {self
            ? '正在升级：下载并校验新版本、备份数据、替换程序后重启面板，通常 1 分钟左右。期间页面会短暂断开，完成后自动刷新。'
            : '正在升级：拉取新镜像、备份数据、重启面板，通常 1–3 分钟。期间页面会短暂断开，完成后自动刷新。'}
        </div>
      )}
      {phase.kind === 'done' && (
        <div className={`mt-4 rounded-lg px-3 py-2.5 text-[13px] ${phase.result === 'upgraded' || phase.result === 'up_to_date' ? 'bg-good-soft' : 'bg-warn-soft'}`}>
          {phase.message}
          {phase.result === 'upgraded' && '，即将刷新页面…'}
        </div>
      )}

      {helper && (
        <div className="mt-4 space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[13px]">
              <div className="font-medium">一键升级</div>
              <div className="text-[12px] text-ink-3">
                {self
                  ? '从 GitHub 下载预编译程序（校验 SHA-256），升级前自动备份数据；新版本 150 秒内没正常启动会自动回退。'
                  : '升级前自动备份；新版本启动失败会自动回滚到原来的版本。'}
              </div>
              {noPackage && <div className="mt-1 text-[12px] text-warn">v{latest?.version} 的 {helper.package} 程序包还没上传完成（发布后几分钟内就绪），稍后点「检查更新」再试。</div>}
            </div>
            <div className="flex flex-wrap gap-2">
              {self && helper.prev_version && (
                <button className="btn" disabled={!!waiting} onClick={() => setConfirmRollback(true)} title="换回升级前保留的旧版本">
                  <Undo2 /> 回退到 v{helper.prev_version}
                </button>
              )}
              {(!self || info.update_available) && (
                <button className="btn btn-primary" disabled={!!waiting || noPackage} onClick={() => setConfirm(true)}>
                  {waiting ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />}
                  {waiting ? '升级中…' : info.update_available ? `升级到 v${latest?.version}` : '重新拉取最新版'}
                </button>
              )}
            </div>
          </div>
          <label className="flex items-start gap-2.5">
            <input type="checkbox" className="mt-0.5" checked={helper.auto} onChange={(e) => toggleAuto(e.target.checked)} />
            <span className="text-[13px]">
              <span className="font-medium">自动升级</span>
              <span className="block text-[12px] text-ink-3">每天凌晨 4–5 点检查，有新的正式版就自动升级（同样先备份、失败回滚），结果通过「通知」推送。</span>
            </span>
          </label>
          {helper.last_run && helper.last_result !== 'installed' && (
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-3">
              上次升级 {fmtAgo(helper.last_run)}
              {res && <Badge tone={res.tone}>{res.label}</Badge>}
              <span className="text-ink-2">{helper.message}</span>
            </div>
          )}
        </div>
      )}

      {info.deploy === 'docker' && !helper && (
        <div className="mt-4 space-y-2 border-t border-line pt-4 text-[13px]">
          <div className="font-medium">升级方法</div>
          <p className="text-[12px] text-ink-3">在服务器上执行下面的命令（升级前自动备份，失败自动回滚）。执行一次后会装上升级助手，以后就能在这里一键升级、开启自动升级。</p>
          <Cmd text={DOCKER_UPGRADE} />
        </div>
      )}

      {info.deploy === 'binary' && !helper && (
        <div className="mt-4 space-y-2 border-t border-line pt-4 text-[13px]">
          <div className="font-medium">升级方法</div>
          {info.self_unsupported && <p className="text-[12px] text-warn">这台面板不能在界面里一键升级：{info.self_unsupported}。</p>}
          <p className="text-[12px] text-ink-3">
            源码部署：在源码目录执行下面的命令（服务名按你的实际配置）。也可以从
            <a className="mx-1 text-accent hover:underline" href={info.releases_url ?? '#'} target="_blank" rel="noreferrer">
              发布页
            </a>
            下载对应架构的程序包，替换程序和 web/dist 后重启。数据目录不受影响，升级前可以先在「安全与备份」里手动备份一次。
          </p>
          <Cmd text={SOURCE_UPGRADE} />
        </div>
      )}

      <ConfirmDialog
        open={confirm}
        title={info.update_available ? `升级到 v${latest?.version}？` : '重新拉取最新版？'}
        description={`面板会重启，期间断开${self ? '约 1 分钟' : ' 1–3 分钟'}；正在运行的抢机任务重启后会自动继续。`}
        confirmLabel="开始升级"
        busy={busy}
        onConfirm={apply}
        onClose={() => setConfirm(false)}
      />
      <ConfirmDialog
        open={confirmRollback}
        title={`回退到 v${helper?.prev_version ?? ''}？`}
        description="换回升级前保留的旧程序和前端并重启面板；数据不变。"
        confirmLabel="回退"
        busy={busy}
        onConfirm={rollback}
        onClose={() => setConfirmRollback(false)}
      />
    </Section>
  )
}
