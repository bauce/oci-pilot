import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Rocket, Sparkles } from 'lucide-react'
import { api, GrabMode, GrabSpec } from '../../api'
import { useApp } from '../../app/store'
import { errMsg } from '../../lib/hooks'
import { Field, SearchInput } from '../../ui/bits'
import { Drawer } from '../../ui/overlay'
import { useToast } from '../../ui/toast'
import { Select } from '../../ui/Select'

const PRESETS = [
  { id: 'a1-1', label: 'ARM 1C / 6G', shape: 'VM.Standard.A1.Flex', ocpus: 1, mem: 6 },
  { id: 'a1-2', label: 'ARM 2C / 12G', shape: 'VM.Standard.A1.Flex', ocpus: 2, mem: 12 },
  { id: 'a1-4', label: 'ARM 4C / 24G', shape: 'VM.Standard.A1.Flex', ocpus: 4, mem: 24 },
  { id: 'e2', label: 'AMD 1C / 1G', shape: 'VM.Standard.E2.1.Micro', ocpus: 1, mem: 1 },
]

export function CreateGrabDrawer({
  open,
  initialIds,
  onClose,
  onCreated,
}: {
  open: boolean
  initialIds?: string[]
  onClose: () => void
  onCreated?: () => void
}) {
  const { accounts, fleet, health, scope, scopedIds } = useApp()
  const toast = useToast()
  const [ids, setIds] = useState<string[]>([])
  const [q, setQ] = useState('')
  const [shape, setShape] = useState('VM.Standard.A1.Flex')
  const [ocpus, setOcpus] = useState(2)
  const [mem, setMem] = useState(12)
  const [disk, setDisk] = useState(50)
  const [name, setName] = useState('oci-arm-2c12g')
  const [nameTouched, setNameTouched] = useState(false)
  const [interval, setIntervalSec] = useState(40)
  const [jitter, setJitter] = useState(10)
  const [region, setRegion] = useState('')
  const [ads, setAds] = useState<string[]>([])
  const [fallback, setFallback] = useState<GrabSpec[]>([])
  const [postOpenPorts, setPostOpenPorts] = useState(false)
  const [postEnableIpv6, setPostEnableIpv6] = useState(false)
  const [os, setOs] = useState('Canonical Ubuntu')
  const [ssh, setSsh] = useState('')
  const [cloudInit, setCloudInit] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<GrabMode>('launch')
  const [tOcpus, setTOcpus] = useState(4)
  const [tMem, setTMem] = useState(24)
  const [step, setStep] = useState(false)
  const resize = mode === 'resize'

  useEffect(() => {
    if (!open) return
    setIds(initialIds?.length ? initialIds : scope !== 'ALL' ? scopedIds : [])
    setQ('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    const [c, g] = resize ? [tOcpus, tMem] : [ocpus, mem]
    if (!nameTouched) setName(shape.includes('A1') ? `oci-arm-${c}c${g}g` : `oci-amd-${c}c${g}g`)
  }, [shape, ocpus, mem, nameTouched, resize, tOcpus, tMem])

  const switchMode = (m: GrabMode) => {
    setMode(m)
    if (m === 'resize') {
      // 升降配: start small (most likely to have stock), aim for the full free allowance.
      setShape('VM.Standard.A1.Flex')
      setOcpus(1)
      setMem(6)
      setTOcpus(4)
      setTMem(24)
    } else {
      setOcpus(2)
      setMem(12)
    }
  }

  const audit = useMemo(() => new Map(fleet?.accounts.map((a) => [a.account.id, a.audit]) ?? []), [fleet])
  const armFree = (id: string) => {
    const a = audit.get(id)
    return a ? { c: Math.max(0, a.arm_ocpus_limit - a.arm_ocpus_used), g: Math.max(0, a.arm_memory_gb_limit - a.arm_memory_gb_used) } : null
  }

  const term = q.trim().toLowerCase()
  const list = accounts.filter((a) => !term || `${a.tenancy_name ?? ''} ${a.name} ${a.user_email ?? ''} ${a.region}`.toLowerCase().includes(term))
  const preset = PRESETS.find((p) => p.shape === shape && p.ocpus === ocpus && p.mem === mem)?.id

  // Smaller specs of the same shape are offered as automatic fallbacks.
  const fallbackOptions: GrabSpec[] = shape.includes('A1')
    ? [4, 3, 2, 1].filter((c) => c < ocpus).map((c) => ({ shape, ocpus: c, memory_in_gbs: c * 6 }))
    : []
  useEffect(() => {
    setFallback((f) => f.filter((x) => x.shape === shape && x.ocpus < ocpus))
  }, [shape, ocpus])
  const hasFb = (f: GrabSpec) => fallback.some((x) => x.ocpus === f.ocpus && x.memory_in_gbs === f.memory_in_gbs)

  // Regions selectable = union of subscribed regions of the chosen accounts.
  const regionOptions = Array.from(
    new Set(accounts.filter((a) => ids.includes(a.id)).flatMap((a) => (a.subscribed_regions?.length ? a.subscribed_regions : [a.region]))),
  ).sort()

  // What the account must have room for in the end.
  const [needC, needG] = resize ? [tOcpus, tMem] : [ocpus, mem]
  const pickFree = () => {
    const next = accounts
      .filter((a) => {
        const f = armFree(a.id)
        return health[a.id]?.status !== 'AUTH_FAILED' && f && f.c >= needC && f.g >= needG
      })
      .map((a) => a.id)
    setIds(next)
    toast(next.length ? `已选中 ${next.length} 个剩余额度足够 ${needC}C/${needG}G 的账号` : '没有额度足够的账号（需要先在概览页巡检一次）', { isErr: !next.length })
  }

  const submit = async () => {
    if (!ids.length) return toast('请至少选择一个账号', { isErr: true })
    if (resize && tOcpus === ocpus && tMem === mem) return toast('先抢的规格和目标规格一样，直接用「直接抢」即可', { isErr: true })
    setBusy(true)
    try {
      const res = await api.fleetBatchGrab({
        account_ids: ids,
        display_name: name,
        shape,
        ocpus,
        memory_in_gbs: mem,
        boot_volume_gb: disk,
        interval_sec: interval,
        os_filter: os,
        ssh_public_key: ssh.trim() || undefined,
        cloud_init_script: cloudInit.trim() || undefined,
        jitter_sec: jitter,
        region: region || undefined,
        availability_domains: ads,
        fallback,
        post_open_ports: postOpenPorts,
        post_enable_ipv6: postEnableIpv6,
        mode,
        ...(resize ? { target_ocpus: tOcpus, target_memory_in_gbs: tMem, resize_step: step } : {}),
      })
      toast(`已创建 ${res.started.length} 个抢机任务${res.failed.length ? `，${res.failed.length} 个失败：${res.failed.map((f) => f.account).join('、')}` : ''}`, {
        isErr: res.started.length === 0,
      })
      if (res.started.length) {
        onCreated?.()
        onClose()
      }
    } catch (e) {
      toast(errMsg(e), { isErr: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={620}
      title="创建抢机任务"
      description="为每个选中的账号启动一个后台任务：轮询可用域与备选规格直到创建成功，遇到 429 限流自动指数退避，服务重启后自动续抢。"
      footer={
        <>
          <span className="mr-auto text-[12px] text-ink-3">
            将创建 {ids.length} 个任务 · {ocpus}C / {mem}G{resize ? ` → ${tOcpus}C / ${tMem}G` : ''} / {disk}GB
          </span>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" onClick={submit} disabled={busy || !ids.length}>
            <Rocket /> {busy ? '创建中…' : '开始抢机'}
          </button>
        </>
      }
    >
      <div className="space-y-6">
        <section>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold">1. 规格</h3>
            <div className="seg" role="group" aria-label="抢机方式">
              <button type="button" aria-pressed={!resize} onClick={() => switchMode('launch')}>
                直接抢
              </button>
              <button type="button" aria-pressed={resize} onClick={() => switchMode('resize')}>
                升降配抢机
              </button>
            </div>
          </div>
          {resize && (
            <p className="mb-3 rounded-md bg-accent-soft px-3 py-2 text-[12px] leading-relaxed text-ink-2">
              有些区域直接开不出 4C/24G。这个模式先抢一台小规格实例（更容易有货），抢到后在后台反复把它升配到目标规格，直到成功；没货时实例保持原规格继续用。每次升配实例会重启一次。
            </p>
          )}
          {resize && <span className="field-label">先抢的小规格</span>}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {PRESETS.filter((p) => !resize || p.shape.includes('Flex')).map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  setShape(p.shape)
                  setOcpus(p.ocpus)
                  setMem(p.mem)
                }}
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  preset === p.id ? 'border-accent bg-accent-soft' : 'border-line hover:border-line-strong'
                }`}
              >
                <span className="block text-[13px] font-semibold">{p.label}</span>
                <span className="mono block text-[11px] text-ink-3">{p.shape.replace('VM.Standard.', '')}</span>
              </button>
            ))}
          </div>
          <div className="mt-3 grid grid-cols-3 gap-3">
            <Field label="OCPU">
              <input type="number" min={1} max={shape.includes('A1') ? 4 : 1} value={ocpus} onChange={(e) => setOcpus(Number(e.target.value))} className="input" />
            </Field>
            <Field label="内存 (GB)">
              <input type="number" min={1} max={shape.includes('A1') ? 24 : 1} value={mem} onChange={(e) => setMem(Number(e.target.value))} className="input" />
            </Field>
            <Field label="引导卷 (GB)">
              <input type="number" min={50} max={200} value={disk} onChange={(e) => setDisk(Number(e.target.value))} className="input" />
            </Field>
          </div>
          {resize && (
            <div className="mt-3 rounded-lg border border-line px-3.5 py-3">
              <span className="field-label">升配目标</span>
              <div className="grid grid-cols-3 items-end gap-3">
                <Field label="目标 OCPU">
                  <input
                    type="number"
                    min={1}
                    max={shape.includes('A1') ? 4 : 64}
                    value={tOcpus}
                    onChange={(e) => {
                      const v = Number(e.target.value)
                      setTOcpus(v)
                      if (shape.includes('A1')) setTMem(v * 6)
                    }}
                    className="input"
                  />
                </Field>
                <Field label="目标内存 (GB)">
                  <input type="number" min={1} max={shape.includes('A1') ? 24 : 1024} value={tMem} onChange={(e) => setTMem(Number(e.target.value))} className="input" />
                </Field>
                <label className="flex h-8 cursor-pointer items-center gap-1.5 text-[13px]" title="每次只多加 1 个 OCPU，每升成一级就保留下来；容量紧张时比一步到位更容易成功">
                  <input type="checkbox" checked={step} onChange={(e) => setStep(e.target.checked)} />
                  逐级升配
                </label>
              </div>
            </div>
          )}
          {fallbackOptions.length > 0 && (
            <div className="mt-3">
              <span className="field-label">降级备选（首选规格没货时依次尝试）</span>
              <div className="flex flex-wrap gap-2">
                {fallbackOptions.map((f) => (
                  <label key={f.ocpus} className={`flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[12px] ${hasFb(f) ? 'border-accent bg-accent-soft' : 'border-line'}`}>
                    <input
                      type="checkbox"
                      checked={hasFb(f)}
                      onChange={() => setFallback(hasFb(f) ? fallback.filter((x) => x.ocpus !== f.ocpus) : [...fallback, f].sort((a, b) => b.ocpus - a.ocpus))}
                    />
                    {f.ocpus}C / {f.memory_in_gbs}G
                  </label>
                ))}
              </div>
            </div>
          )}
        </section>

        <section>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold">
              2. 目标账号 <span className="font-normal text-ink-3">（已选 {ids.length} / {accounts.length}）</span>
            </h3>
            <div className="flex items-center gap-1">
              <button type="button" className="btn btn-ghost btn-sm" onClick={pickFree} title="根据最近一次巡检的额度数据自动勾选">
                <Sparkles /> 选额度足够的
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setIds(accounts.map((a) => a.id))}>
                全选
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setIds([])}>
                清空
              </button>
            </div>
          </div>
          {accounts.length > 6 && (
            <div className="mb-2">
              <SearchInput value={q} onChange={setQ} placeholder="筛选账号…" width={240} />
            </div>
          )}
          <div className="max-h-[260px] overflow-y-auto rounded-lg border border-line">
            {list.map((a) => {
              const on = ids.includes(a.id)
              const f = armFree(a.id)
              const st = health[a.id]?.status
              return (
                <label key={a.id} className={`flex cursor-pointer items-center gap-3 border-b border-line px-3 py-2 last:border-b-0 ${on ? 'bg-accent-soft' : 'hover:bg-surface-2'}`}>
                  <input type="checkbox" checked={on} onChange={() => setIds(on ? ids.filter((x) => x !== a.id) : [...ids, a.id])} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{a.tenancy_name || a.name}</span>
                    <span className="block truncate text-[12px] text-ink-3">
                      {a.region}
                      {a.user_email ? ` · ${a.user_email}` : ''}
                    </span>
                  </span>
                  {st && st !== 'ALIVE' && <span className="badge badge-bad">{st}</span>}
                  {f && (
                    <span className={`mono flex-none text-[12px] ${f.c >= needC && f.g >= needG ? 'text-good' : 'text-ink-3'}`} title="ARM 剩余额度">
                      余 {f.c}C/{f.g}G
                    </span>
                  )}
                </label>
              )
            })}
            {list.length === 0 && <p className="py-6 text-center text-ink-3">没有匹配的账号</p>}
          </div>
        </section>

        <section>
          <h3 className="mb-2 text-[13px] font-semibold">3. 实例设置</h3>
          <div className="grid grid-cols-2 gap-3">
            <Field label="实例名称">
              <input
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  setNameTouched(true)
                }}
                className="input"
              />
            </Field>
            <Field label="系统镜像">
              <Select value={os} onChange={(e) => setOs(e.target.value)} className="select">
                <option value="Canonical Ubuntu">Canonical Ubuntu</option>
                <option value="Oracle Linux">Oracle Linux</option>
                <option value="Oracle Linux Cloud Developer">Oracle Linux Cloud Developer</option>
              </Select>
            </Field>
            <Field label="重试间隔（秒）" hint="过短容易触发 429 限流，建议 30–60">
              <input type="number" min={10} value={interval} onChange={(e) => setIntervalSec(Number(e.target.value))} className="input" />
            </Field>
            <Field label="随机抖动（秒）" hint="每次等待额外加 0~N 秒，避免请求过于规律">
              <input type="number" min={0} max={300} value={jitter} onChange={(e) => setJitter(Number(e.target.value))} className="input" />
            </Field>
            <Field label="区域" hint={regionOptions.length > 1 ? '只对订阅了该区域的账号生效' : undefined}>
              <Select value={region} onChange={(e) => setRegion(e.target.value)} className="select">
                <option value="">各账号的默认区域</option>
                {regionOptions.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </Select>
            </Field>
            <Field label="可用域" hint="不勾选 = 轮询全部可用域">
              <div className="flex h-8 items-center gap-3">
                {['AD-1', 'AD-2', 'AD-3'].map((ad) => (
                  <label key={ad} className="flex items-center gap-1 text-[13px]">
                    <input type="checkbox" checked={ads.includes(ad)} onChange={() => setAds(ads.includes(ad) ? ads.filter((x) => x !== ad) : [...ads, ad])} />
                    {ad}
                  </label>
                ))}
              </div>
            </Field>
          </div>

          <div className="mt-4 rounded-lg border border-line bg-surface-2 px-3.5 py-2.5">
            <div className="mb-1.5 text-[12px] font-semibold text-ink-2">抢到后自动执行（一条龙）</div>
            <div className="flex flex-wrap gap-4 text-[13px]">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={postOpenPorts} onChange={(e) => setPostOpenPorts(e.target.checked)} />
                自动放通安全列表全端口
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={postEnableIpv6} onChange={(e) => setPostEnableIpv6(e.target.checked)} />
                自动开启 IPv6
              </label>
            </div>
          </div>

          <button type="button" className="mt-4 inline-flex items-center gap-1 text-[13px] font-medium text-ink-2 hover:text-ink" onClick={() => setAdvanced((v) => !v)}>
            {advanced ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            高级选项
          </button>
          {advanced && (
            <div className="mt-3 space-y-3">
              <Field label="SSH 公钥" hint="留空则使用每个账号导入时设置的默认公钥">
                <textarea rows={3} value={ssh} onChange={(e) => setSsh(e.target.value)} placeholder="ssh-ed25519 AAAA…" className="textarea mono" />
              </Field>
              <Field label="Cloud-init 开机脚本">
                <textarea rows={5} value={cloudInit} onChange={(e) => setCloudInit(e.target.value)} placeholder={'#!/bin/bash\n…'} className="textarea mono" />
              </Field>
            </div>
          )}
        </section>
      </div>
    </Drawer>
  )
}
