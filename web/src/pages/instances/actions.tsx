import { useState } from 'react'
import { Copy, Crosshair, ExternalLink, Globe, Link2, Play, Power, RotateCcw, RotateCw, Sliders, Square, Terminal, Trash2, Zap, ZapOff } from 'lucide-react'
import { api, FleetInstance, ImageInfo, PublicIpInfo } from '../../api'
import { copyText, errMsg } from '../../lib/hooks'
import { navigate } from '../../lib/router'
import { MenuItem } from '../../ui/Menu'
import { ConfirmDialog, Dialog } from '../../ui/overlay'
import { Field } from '../../ui/bits'
import { useToast } from '../../ui/toast'
import { useExtraActions } from './actions2'
import { useApp } from '../../app/store'
import { Select } from '../../ui/Select'

export const instPath = (i: { account_id: string; id: string }) =>
  `/compute/instances/${encodeURIComponent(i.account_id)}/${encodeURIComponent(i.id)}`

export const sshCmd = (i: FleetInstance) => `ssh ubuntu@${i.public_ip}`

const POWER_LABEL: Record<string, string> = { START: '启动', SOFTSTOP: '停止', STOP: '强制断电', SOFTRESET: '重启', RESET: '强制重启' }

/**
 * All instance operations plus their dialogs. onChanged(silent) is called
 * after anything that alters instance state so the caller can refresh.
 */
export function useInstanceActions(onChanged: (silent?: boolean) => void) {
  const { edition } = useApp()
  const full = edition === 'full'
  const toast = useToast()
  const [busy, setBusy] = useState<Set<string>>(new Set())

  const [resize, setResize] = useState<FleetInstance | null>(null)
  const [ocpus, setOcpus] = useState(2)
  const [mem, setMem] = useState(12)

  const [reinstall, setReinstall] = useState<FleetInstance | null>(null)
  const [images, setImages] = useState<ImageInfo[]>([])
  const [imageId, setImageId] = useState('')
  const [disk, setDisk] = useState(50)
  const [loadingImgs, setLoadingImgs] = useState(false)

  const [consoleFor, setConsoleFor] = useState<FleetInstance | null>(null)
  const [consoleKey, setConsoleKey] = useState('')
  const [consoleCmd, setConsoleCmd] = useState<string | null>(null)

  const [terminate, setTerminate] = useState<FleetInstance | null>(null)
  const [preserve, setPreserve] = useState(false)

  const [powerConfirm, setPowerConfirm] = useState<{ list: FleetInstance[]; action: string } | null>(null)

  const [hunt, setHunt] = useState<FleetInstance | null>(null)
  const [cidrs, setCidrs] = useState('')
  const [huntMax, setHuntMax] = useState(30)
  const [huntInterval, setHuntInterval] = useState(30)

  const [bind, setBind] = useState<FleetInstance | null>(null)
  const [reserved, setReserved] = useState<PublicIpInfo[] | null>(null)
  const [bindId, setBindId] = useState('')

  const extra = useExtraActions(onChanged)

  const mark = (id: string, on: boolean) =>
    setBusy((prev) => {
      const n = new Set(prev)
      if (on) n.add(id)
      else n.delete(id)
      return n
    })

  const guard = async (inst: FleetInstance, fn: () => Promise<void>) => {
    mark(inst.id, true)
    try {
      await fn()
    } catch (e) {
      toast(`${inst.display_name}：${errMsg(e)}`, { isErr: true })
    } finally {
      mark(inst.id, false)
    }
  }

  const power = (list: FleetInstance[], action: string) => {
    const label = POWER_LABEL[action] ?? action
    Promise.all(list.map((inst) => guard(inst, () => api.instanceAction(inst.account_id, inst.id, action, inst.region).then(() => undefined)))).then(() => {
      toast(list.length === 1 ? `已向「${list[0].display_name}」发送${label}指令` : `已向 ${list.length} 台实例发送${label}指令`)
      window.setTimeout(() => onChanged(true), 1500)
    })
  }

  const changeIp = (inst: FleetInstance) =>
    guard(inst, async () => {
      const res = await api.changeIp(inst.account_id, inst.id, inst.region)
      const probe = res.tcp_reachable ? `，22 端口可达（${res.tcp_latency_ms}ms）` : '，22 端口暂不可达'
      toast(`公网 IP 已更换：${res.old_ip || '无'} → ${res.new_ip}${probe}`, {
        actionLabel: '复制新 IP',
        onAction: () => copyText(res.new_ip),
      })
      onChanged(true)
    })

  const enableIpv6 = (inst: FleetInstance) =>
    guard(inst, async () => {
      const res = await api.enableIpv6(inst.account_id, inst.id, inst.region)
      toast(res.alreadyEnabled ? `已有 IPv6：${res.ipv6}` : `IPv6 已开通：${res.ipv6}`, {
        actionLabel: '复制 IPv6',
        onAction: () => copyText(res.ipv6),
      })
      onChanged(true)
    })

  const openResize = (inst: FleetInstance) => {
    setOcpus(inst.ocpus)
    setMem(inst.memory_in_gbs)
    setResize(inst)
  }

  const openReinstall = async (inst: FleetInstance) => {
    setReinstall(inst)
    setImages([])
    setImageId('')
    setDisk(50)
    setLoadingImgs(true)
    try {
      const list = await api.listImages(inst.account_id, inst.shape, inst.region)
      setImages(list)
      if (list[0]) setImageId(list[0].id)
    } catch (e) {
      toast(errMsg(e), { isErr: true })
    } finally {
      setLoadingImgs(false)
    }
  }

  const openConsole = (inst: FleetInstance) => {
    setConsoleCmd(null)
    setConsoleFor(inst)
  }

  const openTerminate = (inst: FleetInstance) => {
    setPreserve(false)
    setTerminate(inst)
  }

  const openHunt = (inst: FleetInstance) => {
    if (inst.public_ip) {
      const [a, b] = inst.public_ip.split('.')
      setCidrs((c) => c || `${a}.${b}.0.0/16`)
    }
    setHunt(inst)
  }

  const openBind = async (inst: FleetInstance) => {
    setBind(inst)
    setReserved(null)
    setBindId('')
    try {
      const list = (await api.listPublicIps(inst.account_id, inst.region)).filter((ip) => ip.region === inst.region)
      setReserved(list)
      const free = list.find((ip) => !ip.assigned_instance_id)
      setBindId(free?.id ?? '__new__')
    } catch (e) {
      toast(errMsg(e), { isErr: true })
      setReserved([])
    }
  }

  const isBusy = (id: string) => busy.has(id)

  const menu = (inst: FleetInstance, opts: { withOpen?: boolean } = {}): MenuItem[] => {
    const stopped = inst.lifecycle_state === 'STOPPED'
    const running = inst.lifecycle_state === 'RUNNING'
    const b = isBusy(inst.id)
    const items: MenuItem[] = []
    if (opts.withOpen) items.push({ label: '查看详情', icon: ExternalLink, onSelect: () => navigate(instPath(inst)) }, 'sep')
    items.push(
      { section: '电源' },
      { label: '启动', icon: Play, disabled: b || !stopped, onSelect: () => power([inst], 'START') },
      { label: '停止', icon: Square, disabled: b || !running, onSelect: () => setPowerConfirm({ list: [inst], action: 'SOFTSTOP' }) },
      { label: '重启', icon: Power, disabled: b || !running, onSelect: () => setPowerConfirm({ list: [inst], action: 'SOFTRESET' }) },
      { label: '强制断电', icon: ZapOff, disabled: b || stopped, hint: '系统卡死时使用', onSelect: () => setPowerConfirm({ list: [inst], action: 'STOP' }) },
      { label: '强制重启', icon: Zap, disabled: b || !running, onSelect: () => setPowerConfirm({ list: [inst], action: 'RESET' }) },
      { section: '网络' },
      { label: '更换公网 IP', icon: RotateCw, disabled: b, onSelect: () => changeIp(inst) },
      ...(full ? [{ label: '定向刷 IP（按网段）', icon: Crosshair, disabled: b, onSelect: () => openHunt(inst) }] : []),
      { label: '绑定保留 IP', icon: Link2, disabled: b, onSelect: () => openBind(inst) },
      { label: inst.ipv6 ? '已开通 IPv6' : '开通 IPv6', icon: Globe, disabled: b || Boolean(inst.ipv6), onSelect: () => enableIpv6(inst) },
      { label: '复制 SSH 命令', icon: Copy, disabled: !inst.public_ip, onSelect: () => copyText(sshCmd(inst)).then(() => toast(`已复制：${sshCmd(inst)}`)) },
      { section: '维护' },
      { label: '调整配置', icon: Sliders, disabled: b || !inst.shape.includes('Flex'), hint: inst.shape.includes('Flex') ? undefined : '仅 Flex 规格可调整', onSelect: () => openResize(inst) },
      { label: '重装系统（保留 IP）', icon: RotateCcw, disabled: b, onSelect: () => openReinstall(inst) },
      // Lite edition: the advanced maintenance tools stay out of the menu.
      ...(full ? [{ label: '串口控制台', icon: Terminal, disabled: b, onSelect: () => openConsole(inst) }, ...extra.items(inst, b)] : []),
      'sep',
      { label: '终止实例', icon: Trash2, danger: true, disabled: b, onSelect: () => openTerminate(inst) },
    )
    return items
  }

  const doResize = () => {
    if (!resize) return
    const inst = resize
    guard(inst, async () => {
      await api.resizeInstance(inst.account_id, inst.id, ocpus, mem, inst.region)
      toast(`已提交调整：${ocpus} OCPU / ${mem} GB，实例会短暂重启`)
      setResize(null)
      window.setTimeout(() => onChanged(true), 1500)
    })
  }

  // 升降配抢机: keep retrying the resize in a background grab job until capacity frees up.
  const doResizeGrab = () => {
    if (!resize) return
    const inst = resize
    guard(inst, async () => {
      await api.startGrabJob({
        account_id: inst.account_id,
        region: inst.region,
        mode: 'resize',
        resize_instance_id: inst.id,
        target_ocpus: ocpus,
        target_memory_in_gbs: mem,
        resize_step: false,
        display_name: inst.display_name,
        shape: inst.shape,
        ocpus: inst.ocpus,
        memory_in_gbs: inst.memory_in_gbs,
        boot_volume_gb: 50,
        interval_sec: 60,
        jitter_sec: 15,
      })
      setResize(null)
      toast(`已创建升配抢机任务：${inst.ocpus}C/${inst.memory_in_gbs}G → ${ocpus}C/${mem}G`, { actionLabel: '查看任务', onAction: () => navigate('/compute/grabber') })
    })
  }

  const doReinstall = () => {
    if (!reinstall || !imageId) return
    const inst = reinstall
    guard(inst, async () => {
      const res = await api.reinstallOs(inst.account_id, inst.id, imageId, disk, inst.region)
      toast(res.message || '重装任务已提交')
      setReinstall(null)
      window.setTimeout(() => onChanged(true), 2000)
    })
  }

  const doConsole = () => {
    if (!consoleFor) return
    if (!consoleKey.trim()) return toast('请先粘贴 SSH 公钥', { isErr: true })
    const inst = consoleFor
    guard(inst, async () => {
      const res = await api.createConsole(inst.account_id, inst.id, consoleKey.trim(), inst.region)
      setConsoleCmd(res.connectionString || JSON.stringify(res))
    })
  }

  const doTerminate = () => {
    if (!terminate) return
    const inst = terminate
    guard(inst, async () => {
      await api.terminateInstance(inst.account_id, inst.id, preserve, inst.region)
      toast(`已提交终止「${inst.display_name}」`)
      setTerminate(null)
      window.setTimeout(() => onChanged(true), 1500)
    })
  }

  const doHunt = () => {
    if (!hunt) return
    const list = cidrs.split(/[\s,，]+/).map((c) => c.trim()).filter(Boolean)
    if (!list.length) return toast('请填写至少一个目标网段', { isErr: true })
    const inst = hunt
    guard(inst, async () => {
      await api.startIpHunt({
        account_id: inst.account_id,
        region: inst.region,
        instance_id: inst.id,
        instance_name: inst.display_name,
        cidrs: list,
        max_attempts: huntMax,
        interval_sec: huntInterval,
      })
      toast(`已开始为「${inst.display_name}」刷 IP，命中后会推送通知`, { actionLabel: '查看任务', onAction: () => navigate('/network/ip-hunt') })
      setHunt(null)
    })
  }

  const doBind = () => {
    if (!bind || !bindId) return
    const inst = bind
    guard(inst, async () => {
      if (bindId === '__new__') {
        const ip = await api.createPublicIp(inst.account_id, inst.region, `${inst.display_name}-ip`, inst.id)
        toast(`已创建保留 IP ${ip.ipAddress} 并绑定到「${inst.display_name}」`)
      } else {
        await api.assignPublicIp(inst.account_id, bindId, inst.id, inst.region)
        toast(`已将保留 IP 绑定到「${inst.display_name}」，原临时 IP 已释放`)
      }
      setBind(null)
      window.setTimeout(() => onChanged(true), 1500)
    })
  }

  const freeMax = resize?.shape.includes('A1') ? 4 : 64

  const dialogs = (
    <>
      {extra.dialogs}
      <ConfirmDialog
        open={Boolean(powerConfirm)}
        title={`${POWER_LABEL[powerConfirm?.action ?? ''] ?? ''}实例`}
        tone={powerConfirm?.action === 'STOP' || powerConfirm?.action === 'RESET' ? 'danger' : 'primary'}
        description={
          powerConfirm && (powerConfirm.list.length === 1 ? `「${powerConfirm.list[0].display_name}」` : `已选的 ${powerConfirm.list.length} 台实例`)
        }
        confirmLabel={POWER_LABEL[powerConfirm?.action ?? ''] ?? '确认'}
        onClose={() => setPowerConfirm(null)}
        onConfirm={() => {
          if (powerConfirm) power(powerConfirm.list, powerConfirm.action)
          setPowerConfirm(null)
        }}
      >
        <p className="text-ink-2">
          {{
            SOFTSTOP: '发送 ACPI 关机信号，系统会先正常关闭进程（最多约 15 分钟后自动断电）。',
            SOFTRESET: '发送 ACPI 重启信号，系统会先正常关闭进程再启动。',
            STOP: '立即切断电源，相当于拔电源线，未保存的数据会丢失。',
            RESET: '立即硬重启，相当于按机箱重启键，未保存的数据会丢失。',
          }[powerConfirm?.action ?? ''] ?? ''}
        </p>
      </ConfirmDialog>

      <Dialog
        open={Boolean(resize)}
        title="调整实例配置"
        description={`${resize?.display_name ?? ''} · ${resize?.shape ?? ''}`}
        onClose={() => setResize(null)}
        footer={
          <>
            <button className="btn" onClick={() => setResize(null)}>
              取消
            </button>
            <button
              className="btn"
              onClick={doResizeGrab}
              disabled={!resize || isBusy(resize.id) || (ocpus === resize.ocpus && mem === resize.memory_in_gbs)}
              title="没货（Out of host capacity）时在后台一直重试，直到调整成功"
            >
              没货就一直抢
            </button>
            <button className="btn btn-primary" onClick={doResize} disabled={resize ? isBusy(resize.id) : false}>
              保存更改
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label={`OCPU：${ocpus}`} hint={resize?.shape.includes('A1') ? 'Always Free 上限为全账号合计 4 OCPU / 24 GB' : undefined}>
            <input
              type="range"
              min={1}
              max={freeMax}
              value={ocpus}
              onChange={(e) => {
                const v = Number(e.target.value)
                setOcpus(v)
                if (resize?.shape.includes('A1')) setMem(v * 6)
              }}
              className="w-full"
            />
          </Field>
          <Field label="内存 (GB)">
            <input type="number" min={1} max={1024} value={mem} onChange={(e) => setMem(Number(e.target.value))} className="input" />
          </Field>
          <p className="rounded-md bg-warn-soft px-3 py-2 text-[12px] text-warn">提交后实例会重启以应用新配置。</p>
          <p className="text-[12px] text-ink-3">升配报「Out of host capacity」时，点「没货就一直抢」创建升降配抢机任务，后台反复重试直到升配成功。</p>
        </div>
      </Dialog>

      <Dialog
        open={Boolean(reinstall)}
        title="重装系统（保留公网 IP）"
        description={reinstall?.display_name}
        width={520}
        onClose={() => setReinstall(null)}
        footer={
          <>
            <button className="btn" onClick={() => setReinstall(null)}>
              取消
            </button>
            <button className="btn btn-danger" onClick={doReinstall} disabled={!imageId || (reinstall ? isBusy(reinstall.id) : false)}>
              重装系统
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="目标镜像">
            {loadingImgs ? (
              <div className="h-8 animate-pulse rounded-md bg-surface-3" />
            ) : (
              <Select value={imageId} onChange={(e) => setImageId(e.target.value)} className="select">
                {images.map((im) => (
                  <option key={im.id} value={im.id}>
                    {im.display_name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="新引导卷大小 (GB)" hint="账号内全部引导卷合计 200 GB 以内免费">
            <input type="number" min={50} max={200} value={disk} onChange={(e) => setDisk(Number(e.target.value))} className="input" />
          </Field>
          <ol className="list-decimal space-y-1 rounded-md bg-surface-2 py-2.5 pr-3 pl-8 text-[12px] text-ink-2">
            <li>用新镜像创建引导卷</li>
            <li>停止实例并替换引导卷</li>
            <li>启动实例，公网 IP 保持不变</li>
          </ol>
          <p className="text-[12px] text-ink-3">旧引导卷会变成孤立卷，可在「存储 › 引导卷」清理以释放额度。</p>
        </div>
      </Dialog>

      <Dialog
        open={Boolean(consoleFor)}
        title="串口控制台连接"
        description={`${consoleFor?.display_name ?? ''} · SSH 失联或防火墙配错时用于救援`}
        width={560}
        onClose={() => setConsoleFor(null)}
        footer={
          consoleCmd ? (
            <>
              <button className="btn" onClick={() => setConsoleFor(null)}>
                关闭
              </button>
              <button className="btn btn-primary" onClick={() => copyText(consoleCmd).then(() => toast('已复制连接命令'))}>
                <Copy /> 复制命令
              </button>
            </>
          ) : (
            <>
              <button className="btn" onClick={() => setConsoleFor(null)}>
                取消
              </button>
              <button className="btn btn-primary" onClick={doConsole} disabled={consoleFor ? isBusy(consoleFor.id) : false}>
                创建连接
              </button>
            </>
          )
        }
      >
        {consoleCmd ? (
          <div className="space-y-2">
            <p className="text-good">连接已创建，在本地终端执行：</p>
            <pre className="mono max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-surface-2 p-3">{consoleCmd}</pre>
          </div>
        ) : (
          <Field label="SSH 公钥" hint="用于串口连接鉴权，需与本地私钥配对">
            <textarea rows={4} value={consoleKey} onChange={(e) => setConsoleKey(e.target.value)} placeholder="ssh-ed25519 AAAA…" className="textarea mono" />
          </Field>
        )}
      </Dialog>

      <Dialog
        open={Boolean(hunt)}
        title="定向刷 IP"
        description={`${hunt?.display_name ?? ''} · 当前 ${hunt?.public_ip ?? '无公网 IP'}`}
        width={520}
        onClose={() => setHunt(null)}
        footer={
          <>
            <button className="btn" onClick={() => setHunt(null)}>
              取消
            </button>
            <button className="btn btn-primary" onClick={doHunt} disabled={hunt ? isBusy(hunt.id) : false}>
              <Crosshair /> 开始刷 IP
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="目标网段" hint="每行或用逗号分隔，例如 129.146.0.0/16。新 IP 落在任意一个网段内即停止。">
            <textarea rows={3} className="textarea mono" value={cidrs} onChange={(e) => setCidrs(e.target.value)} placeholder="129.146.0.0/16" />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="最多尝试次数">
              <input type="number" min={1} max={500} className="input" value={huntMax} onChange={(e) => setHuntMax(Number(e.target.value))} />
            </Field>
            <Field label="间隔（秒）" hint="不低于 10 秒">
              <input type="number" min={10} max={3600} className="input" value={huntInterval} onChange={(e) => setHuntInterval(Number(e.target.value))} />
            </Field>
          </div>
          <p className="rounded-md bg-warn-soft px-3 py-2 text-[12px] text-warn">每次尝试都会释放当前临时公网 IP 并申请新 IP，任务期间实例的公网地址会反复变化。已绑定保留 IP 的实例不适用。</p>
        </div>
      </Dialog>

      <Dialog
        open={Boolean(bind)}
        title="绑定保留公网 IP"
        description={`${bind?.display_name ?? ''} · ${bind?.region ?? ''}`}
        width={500}
        onClose={() => setBind(null)}
        footer={
          <>
            <button className="btn" onClick={() => setBind(null)}>
              取消
            </button>
            <button className="btn btn-primary" onClick={doBind} disabled={!bindId || (bind ? isBusy(bind.id) : false)}>
              <Link2 /> 绑定
            </button>
          </>
        }
      >
        {reserved === null ? (
          <div className="h-16 animate-pulse rounded-md bg-surface-3" />
        ) : (
          <div className="space-y-2">
            {reserved.map((ip) => (
              <label key={ip.id} className={`flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2 ${bindId === ip.id ? 'border-accent bg-accent-soft' : 'border-line'}`}>
                <input type="radio" checked={bindId === ip.id} onChange={() => setBindId(ip.id)} />
                <span className="mono font-medium">{ip.ip_address}</span>
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-3">
                  {ip.display_name}
                  {ip.assigned_instance_name ? ` · 当前绑定 ${ip.assigned_instance_name}（会被解绑）` : ' · 空闲'}
                </span>
              </label>
            ))}
            <label className={`flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2 ${bindId === '__new__' ? 'border-accent bg-accent-soft' : 'border-line'}`}>
              <input type="radio" checked={bindId === '__new__'} onChange={() => setBindId('__new__')} />
              <span className="font-medium">新建一个保留 IP 并绑定</span>
            </label>
            <p className="pt-1 text-[12px] text-ink-3">实例当前的临时公网 IP 会被释放。保留 IP 在实例终止后仍归你所有，可随时换绑到其他实例。</p>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={Boolean(terminate)}
        tone="danger"
        title="终止实例"
        description={terminate ? `${terminate.display_name}${terminate.public_ip ? ` · ${terminate.public_ip}` : ''}` : undefined}
        confirmLabel="终止实例"
        requireText={terminate?.display_name}
        busy={terminate ? isBusy(terminate.id) : false}
        onClose={() => setTerminate(null)}
        onConfirm={doTerminate}
      >
        <p className="text-ink-2">实例会被永久删除，无法恢复。</p>
        <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-md border border-line p-3">
          <input type="checkbox" checked={preserve} onChange={(e) => setPreserve(e.target.checked)} className="mt-0.5" />
          <span>
            <span className="font-medium">保留引导卷</span>
            <span className="block text-[12px] text-ink-3">保留磁盘数据，但会继续占用 200 GB 免费存储额度。</span>
          </span>
        </label>
      </ConfirmDialog>
    </>
  )

  return { menu, dialogs, isBusy, power, changeIp, enableIpv6, openResize, openReinstall, openConsole, openTerminate, askPower: (list: FleetInstance[], action: string) => setPowerConfirm({ list, action }) }
}
