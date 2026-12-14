import { createContext, ReactNode, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Archive,
  Bell,
  Database,
  Globe2,
  Image,
  ListChecks,
  Package,
  ShieldHalf,
  Workflow,
  Check,
  Crosshair,
  Gauge,
  Globe,
  KeyRound,
  ScrollText,
  ChevronDown,
  ChevronRight,
  Cloud,
  HardDrive,
  LayoutDashboard,
  Lock,
  Menu as MenuIcon,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Rocket,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  Users,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { api, getPilotToken, setPilotToken } from '../api'
import { usePersistent } from '../lib/hooks'
import { href, navigate, Route } from '../lib/router'
import { useApp } from './store'
import { SidebarVersion, UpdateBanner } from '../pages/system/Update'

export interface NavItem {
  label: string
  path: string
  icon: LucideIcon
  desc: string
  /** shown in the lite edition */
  lite?: boolean
}

export const NAV: { group: string | null; items: NavItem[] }[] = [
  { group: null, items: [{ label: '概览', lite: true, path: '/', icon: LayoutDashboard, desc: '全部账号的健康、额度与任务一览' }] },
  {
    group: '计算',
    items: [
      { label: '实例', lite: true, path: '/compute/instances', icon: Server, desc: '跨账号、跨区域实例列表，创建、电源、换 IP、重装' },
      { label: '抢机任务', lite: true, path: '/compute/grabber', icon: Rocket, desc: '多可用域轮询、规格降级、限流退避的后台抢机' },
      { label: '后台任务', path: '/compute/tasks', icon: ListChecks, desc: '刷 IP、救援模式等长时间运行的任务' },
      { label: '自定义镜像', path: '/storage/images', icon: Image, desc: '从实例制作镜像，用于创建或重装' },
    ],
  },
  {
    group: '网络',
    items: [
      { label: '安全列表', lite: true, path: '/network/security-lists', icon: ShieldCheck, desc: '入站/出站规则编辑、端口模板、VCN 初始化' },
      { label: '网络安全组', path: '/network/nsgs', icon: ShieldHalf, desc: '按网卡生效的防火墙规则' },
      { label: '保留公网 IP', lite: true, path: '/network/reserved-ips', icon: Globe, desc: '静态 IP 池，在实例之间随时换绑' },
      { label: '定向刷 IP', path: '/network/ip-hunt', icon: Crosshair, desc: '循环更换公网 IP 直到命中目标网段' },
    ],
  },
  {
    group: '存储',
    items: [
      { label: '引导卷', lite: true, path: '/storage/boot-volumes', icon: HardDrive, desc: '扩容、快照备份、清理孤立卷' },
      { label: '块存储卷', path: '/storage/block-volumes', icon: Database, desc: '数据盘创建、挂载、扩容' },
      { label: '备份', path: '/storage/backups', icon: Archive, desc: '卷备份、恢复与定时快照' },
      { label: '对象存储', path: '/storage/buckets', icon: Package, desc: '存储桶、文件管理、分享链接、生命周期' },
    ],
  },
  {
    group: '监控与自动化',
    items: [
      { label: '流量', lite: true, path: '/monitoring/traffic', icon: Activity, desc: '本月出站流量与超限熔断' },
      { label: '动态域名', path: '/automation/ddns', icon: Globe2, desc: 'IP 变化后自动更新 Cloudflare / 阿里云 / DNSPod / Namecheap' },
      { label: '工作流', path: '/automation/workflows', icon: Workflow, desc: '触发条件 + 动作的自动化规则' },
    ],
  },
  {
    group: '治理',
    items: [
      { label: '服务限额', path: '/governance/limits', icon: Gauge, desc: '各区域 ARM/AMD/存储/IP 配额与用量' },
      { label: '审计日志', path: '/governance/audit', icon: ScrollText, desc: '租户内的写操作记录，排查非授权访问' },
    ],
  },
  { group: '身份与安全', items: [{ label: '租户账号', lite: true, path: '/identity/accounts', icon: Users, desc: '导入账号、代理、探活、API 密钥审计' }] },
  {
    group: '系统',
    items: [
      { label: '通知', lite: true, path: '/settings/notifications', icon: Bell, desc: 'Telegram、Bark、钉钉、飞书、企业微信等推送' },
      { label: '安全与备份', lite: true, path: '/settings/security', icon: KeyRound, desc: '两步验证、API 令牌、加密备份、主密钥' },
      { label: '系统设置', lite: true, path: '/settings/system', icon: Settings, desc: '定时巡检、实例保活、面板密码、版本更新、外观' },
    ],
  },
]

export const ALL_NAV = NAV.flatMap((g) => g.items.map((i) => ({ ...i, group: g.group })))

/** Menu for the current edition: lite keeps the everyday pages; every page stays reachable by URL. */
export function navFor(edition: 'full' | 'lite') {
  if (edition === 'full') return NAV
  return NAV.map((g) => ({ ...g, items: g.items.filter((i) => i.lite) })).filter((g) => g.items.length > 0)
}

export function matchNav(path: string) {
  if (path === '/') return ALL_NAV[0]
  return ALL_NAV.filter((n) => n.path !== '/' && path.startsWith(n.path)).sort((a, b) => b.path.length - a.path.length)[0]
}

// Detail pages publish the name of the resource they show for the breadcrumb.
const CrumbCtx = createContext<(label: string | null) => void>(() => {})
export function useCrumb(label: string | null | undefined) {
  const set = useContext(CrumbCtx)
  useEffect(() => {
    set(label ?? null)
    return () => set(null)
  }, [label, set])
}

function healthTone(s?: string) {
  return s === 'ALIVE' ? 'text-good' : s === 'RATE_LIMITED' ? 'text-warn' : s ? 'text-bad' : 'text-ink-3'
}

function Sidebar({ route, collapsed, onNavigate }: { route: Route; collapsed: boolean; onNavigate?: () => void }) {
  const { fleet, edition } = useApp()
  const active = matchNav(route.path)
  const badges: Record<string, { n: number; tone: string } | undefined> = {
    '/compute/grabber': fleet?.summary.active_grab_jobs ? { n: fleet.summary.active_grab_jobs, tone: 'bg-accent-soft text-accent' } : undefined,
    '/compute/tasks': fleet?.summary.active_tasks ? { n: fleet.summary.active_tasks, tone: 'bg-accent-soft text-accent' } : undefined,
    '/identity/accounts': (() => {
      const bad = fleet?.accounts.filter((a) => a.health.status !== 'ALIVE').length ?? 0
      return bad ? { n: bad, tone: 'bg-bad-soft text-bad' } : undefined
    })(),
  }

  return (
    <nav className="flex h-full flex-col" aria-label="主导航">
      <a href={href('/')} onClick={onNavigate} className={`flex h-14 flex-none items-center gap-2.5 border-b border-line ${collapsed ? 'justify-center' : 'px-4'}`}>
        <span className="flex h-7 w-7 flex-none items-center justify-center rounded-md bg-accent text-[var(--accent-ink)]">
          <Cloud className="h-4 w-4" />
        </span>
        {!collapsed && (
          <span className="min-w-0">
            <span className="font-display block text-[18px] font-bold leading-tight">OCI Pilot</span>
            <span className="block text-[11px] leading-tight text-ink-3">云资源控制台{edition === 'lite' ? ' · 精简版' : ''}</span>
          </span>
        )}
      </a>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
        {navFor(edition).map((g, gi) => (
          <div key={gi} className={gi ? 'mt-4' : ''}>
            {g.group &&
              (collapsed ? (
                <div className="mx-2 mb-2 border-t border-line" />
              ) : (
                <div className="mb-1 px-2.5 text-[11px] font-semibold uppercase tracking-wider text-ink-3">{g.group}</div>
              ))}
            {g.items.map((it) => {
              const on = active?.path === it.path
              const Icon = it.icon
              const badge = badges[it.path]
              return (
                <a
                  key={it.path}
                  href={href(it.path)}
                  onClick={onNavigate}
                  title={collapsed ? it.label : undefined}
                  aria-current={on ? 'page' : undefined}
                  className={`relative mb-0.5 flex h-8 items-center gap-2.5 rounded-md text-[13px] transition-colors ${
                    collapsed ? 'justify-center' : 'px-2.5'
                  } ${on ? 'bg-accent-soft font-semibold text-accent' : 'text-ink-2 hover:bg-surface-3 hover:text-ink'}`}
                >
                  {on && !collapsed && <span className="absolute top-1.5 bottom-1.5 -left-2 w-[3px] rounded-r bg-accent" />}
                  <Icon className="h-4 w-4 flex-none" />
                  {!collapsed && <span className="min-w-0 flex-1 truncate">{it.label}</span>}
                  {badge &&
                    (collapsed ? (
                      <span className={`absolute top-1 right-1.5 h-1.5 w-1.5 rounded-full ${badge.tone.includes('bad') ? 'bg-bad' : 'bg-accent'}`} />
                    ) : (
                      <span className={`rounded-full px-1.5 text-[11px] font-semibold ${badge.tone}`}>{badge.n}</span>
                    ))}
                </a>
              )
            })}
          </div>
        ))}
      </div>
      <SidebarVersion collapsed={collapsed} onNavigate={onNavigate} />
    </nav>
  )
}

function ScopePicker() {
  const { accounts, scope, setScope, health, groups, scopedIds } = useApp()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const isGroup = scope.startsWith('GROUP:')
  const activeGroup = isGroup ? scope.slice(6) : null
  const active = scope === 'ALL' || isGroup ? null : accounts.find((a) => a.id === scope)
  const term = q.trim().toLowerCase()
  const matchedGroups = groups.filter((g) => !term || g.name.toLowerCase().includes(term))
  const list = accounts.filter(
    (a) => !term || `${a.tenancy_name ?? ''} ${a.name} ${a.user_email ?? ''} ${a.region} ${a.group ?? ''}`.toLowerCase().includes(term),
  )

  const pick = (id: string) => {
    setScope(id)
    setOpen(false)
    setQ('')
  }

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex h-8 max-w-[260px] items-center gap-2 rounded-[8px] border border-line-strong bg-raised px-2.5 text-[13px] hover:border-ink-3"
        title="账号范围：列表页只显示此范围内的资源"
      >
        <span className="hidden text-ink-3 sm:inline">范围</span>
        {active ? (
          <>
            <span className={`dot ${healthTone(health[active.id]?.status)}`} />
            <span className="truncate font-medium">{active.tenancy_name || active.name}</span>
            <span className="hidden text-[11px] text-ink-3 md:inline">{active.region}</span>
          </>
        ) : activeGroup ? (
          <span className="truncate font-medium">
            分组: {activeGroup} ({scopedIds.length})
          </span>
        ) : (
          <span className="truncate font-medium">全部账号 ({accounts.length})</span>
        )}
        <ChevronDown className="h-3.5 w-3.5 flex-none text-ink-3" />
      </button>

      {open && (
        <div className="anim-pop absolute right-0 z-50 mt-1.5 w-[320px] overflow-hidden rounded-[12px] border border-line bg-raised" style={{ boxShadow: 'var(--shadow-pop)' }}>
          <div className="border-b border-line p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="搜索分组、租户、邮箱、区域…"
                className="input input-sm"
                style={{ paddingLeft: 28 }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && list.length === 1) pick(list[0].id)
                }}
              />
            </div>
          </div>
          <div className="max-h-[360px] overflow-y-auto p-1">
            {!term && (
              <button type="button" onClick={() => pick('ALL')} className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-surface-3">
                <Users className="h-4 w-4 text-ink-3" />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">全部账号</span>
                  <span className="block text-[12px] text-ink-3">聚合显示 {accounts.length} 个账号的资源</span>
                </span>
                {scope === 'ALL' && <Check className="h-4 w-4 text-accent" />}
              </button>
            )}
            {matchedGroups.length > 0 && (
              <>
                <div className="my-1 border-t border-line" />
                <div className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-ink-3">按分组筛选</div>
                {matchedGroups.map((g) => (
                  <button
                    key={g.name}
                    type="button"
                    onClick={() => pick(`GROUP:${g.name}`)}
                    className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left hover:bg-surface-3"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">{g.name}</span>
                    <span className="text-[11px] text-ink-3">{g.count} 个账号</span>
                    {scope === `GROUP:${g.name}` && <Check className="h-4 w-4 flex-none text-accent" />}
                  </button>
                ))}
              </>
            )}
            {accounts.length > 0 && <div className="my-1 border-t border-line" />}
            {list.map((a) => (
              <button key={a.id} type="button" onClick={() => pick(a.id)} className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left hover:bg-surface-3">
                <span className={`dot ${healthTone(health[a.id]?.status)}`} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate font-medium">{a.tenancy_name || a.name}</span>
                    {a.group && <span className="flex-none rounded bg-surface-3 px-1.5 text-[10px] text-ink-2">{a.group}</span>}
                    <span className="flex-none text-[11px] text-ink-3">{a.region}</span>
                  </span>
                  {a.user_email && <span className="block truncate text-[12px] text-ink-3">{a.user_email}</span>}
                </span>
                {scope === a.id && <Check className="h-4 w-4 flex-none text-accent" />}
              </button>
            ))}
            {list.length === 0 && matchedGroups.length === 0 && <p className="px-3 py-6 text-center text-ink-3">没有匹配的账号或分组</p>}
          </div>
          <div className="border-t border-line bg-surface-2 p-1.5">
            <a href={href('/identity/accounts?import=1')} onClick={() => setOpen(false)} className="flex h-8 items-center justify-center rounded-md text-[12px] font-medium text-accent hover:bg-surface-3">
              + 导入账号
            </a>
          </div>
        </div>
      )}
    </div>
  )
}

function Breadcrumbs({ route, tail }: { route: Route; tail: string | null }) {
  const nav = matchNav(route.path)
  const crumbs: { label: string; to?: string }[] = []
  if (nav && nav.path !== '/') {
    const group = ALL_NAV.find((n) => n.path === nav.path)?.group
    if (group) crumbs.push({ label: group })
    crumbs.push({ label: nav.label, to: tail ? nav.path : undefined })
    if (tail) crumbs.push({ label: tail })
  } else {
    crumbs.push({ label: '概览' })
  }
  return (
    <ol className="flex min-w-0 items-center gap-1 text-[13px]">
      {crumbs.map((c, i) => (
        <li key={i} className="flex min-w-0 items-center gap-1">
          {i > 0 && <ChevronRight className="h-3.5 w-3.5 flex-none text-ink-3" />}
          {c.to ? (
            <a href={href(c.to)} className="truncate text-ink-3 hover:text-ink hover:underline">
              {c.label}
            </a>
          ) : (
            <span className={`truncate ${i === crumbs.length - 1 ? 'font-medium text-ink' : 'text-ink-3'}`}>{c.label}</span>
          )}
        </li>
      ))}
    </ol>
  )
}

export function Shell({ route, children, onOpenPalette }: { route: Route; children: ReactNode; onOpenPalette: () => void }) {
  const { theme, setTheme } = useApp()
  const [collapsed, setCollapsed] = usePersistent('oci-pilot-sidebar-collapsed', false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [tail, setTail] = useState<string | null>(null)
  const hasToken = Boolean(getPilotToken())

  useEffect(() => setMobileOpen(false), [route.path])

  const isMac = useMemo(() => /Mac|iPhone|iPad/.test(navigator.platform), [])

  return (
    <CrumbCtx.Provider value={setTail}>
      <div className="flex h-screen overflow-hidden">
        {/* Desktop sidebar */}
        <aside
          className="hidden flex-none border-r border-line bg-sidebar transition-[width] duration-200 lg:block"
          style={{ width: collapsed ? 56 : 232 }}
        >
          <Sidebar route={route} collapsed={collapsed} />
        </aside>

        {/* Mobile sidebar */}
        {mobileOpen && (
          <div className="anim-fade fixed inset-0 z-50 lg:hidden" style={{ background: 'var(--overlay)' }} onMouseDown={(e) => e.target === e.currentTarget && setMobileOpen(false)}>
            <aside className="h-full w-[260px] border-r border-line bg-sidebar" style={{ animation: 'slide-in-left 0.2s ease-out' }}>
              <button type="button" className="btn btn-ghost btn-icon btn-sm absolute top-3 left-[268px] text-white" aria-label="关闭菜单" onClick={() => setMobileOpen(false)}>
                <X />
              </button>
              <Sidebar route={route} collapsed={false} onNavigate={() => setMobileOpen(false)} />
            </aside>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-14 flex-none items-center gap-2 relative z-30 border-b border-line bg-topbar px-3 backdrop-blur-md sm:px-4">
            <button type="button" className="btn btn-ghost btn-icon btn-sm lg:hidden" aria-label="打开菜单" onClick={() => setMobileOpen(true)}>
              <MenuIcon />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm hidden lg:inline-flex"
              aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
              title={collapsed ? '展开侧边栏' : '收起侧边栏'}
              onClick={() => setCollapsed(!collapsed)}
            >
              {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            </button>
            <div className="hidden min-w-0 flex-1 sm:block">
              <Breadcrumbs route={route} tail={tail} />
            </div>
            <div className="flex-1 sm:hidden" />

            <button
              type="button"
              onClick={onOpenPalette}
              className="flex h-8 items-center gap-2 rounded-[8px] border border-line-strong bg-raised px-2.5 text-[13px] text-ink-3 hover:border-ink-3 hover:text-ink-2 md:w-[260px]"
            >
              <Search className="h-3.5 w-3.5" />
              <span className="hidden min-w-0 flex-1 truncate whitespace-nowrap text-left md:inline">搜索实例、IP、账号、功能…</span>
              <span className="hidden md:inline-flex items-center gap-0.5">
                <kbd className="kbd">{isMac ? '⌘' : 'Ctrl'}</kbd>
                <kbd className="kbd">K</kbd>
              </span>
            </button>

            <ScopePicker />

            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
              aria-label="切换主题"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            >
              {theme === 'dark' ? <Sun /> : <Moon />}
            </button>
            {hasToken && (
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                title="锁定面板（退出登录）"
                aria-label="锁定面板"
                onClick={() => {
                  api.authLogout().finally(() => {
                    setPilotToken('')
                    window.dispatchEvent(new CustomEvent('oci-auth-required'))
                  })
                }}
              >
                <Lock />
              </button>
            )}
          </header>

          <main className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-[1480px] px-4 py-5 sm:px-6 sm:py-6">
              <UpdateBanner />
              {children}
            </div>
          </main>
        </div>
      </div>
    </CrumbCtx.Provider>
  )
}

export function goto(path: string) {
  navigate(path)
}
