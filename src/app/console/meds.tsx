"use client";
// 服药记录页签: 服药记录表(GET /api/med/logs?run=all)+ 服药计划表与新增 / 修改表单(GET /api/config 取计划; PUT /api/med/schedules 保存, 护理及以上), 5 s 轮询。
// 只记录"提醒 → 确认 / 升级", 不判断剂量、不发药(与后端一致)。
import { useState, type FormEvent, type InputHTMLAttributes } from "react";
import { ACK_SOURCE_TEXT, BTN, BTN_PRIMARY, ELDERS, FIELD, MED_STATE_TEXT, MED_STATE_TONE, MED_WAYPOINTS, TD, TH, TABLE, Loading, OutcomeView, Pill, Problem, Slot, label, rows, useAction, when } from "./shared";
import type { Tone } from "./shared";

/** /api/config 里的计划字段是驼峰(来自引擎状态); PUT 的请求体是下划线(见 server/api/routes.ts) */
export interface Schedule { id: string; elderId: string; time: string; medName: string; slot: string; color: string; waypointId: string; enabled: boolean }
export interface ConfigResp { ok?: boolean; schedules?: Schedule[] }
export interface MedLog { taskId: string; elderId: string; scheduleId: string | null; state: string; remindedAt?: string | null; reRemindedAt?: string | null; ackedAt?: string | null; ackSource?: string | null; escalatedAt?: string | null }
export interface MedLogsResp { ok?: boolean; items?: MedLog[] }

interface Form { id: string; elder_id: string; time: string; med_name: string; slot: string; color: string; waypoint_id: string; enabled: boolean }
type TextKey = "id" | "time" | "med_name" | "slot" | "color";
const EMPTY: Form = { id: "", elder_id: "A01", time: "08:00", med_name: "", slot: "1号槽", color: "蓝色", waypoint_id: "P2", enabled: true };
const fromSchedule = (s: Schedule): Form => ({ id: s.id, elder_id: s.elderId, time: s.time, med_name: s.medName, slot: s.slot, color: s.color, waypoint_id: s.waypointId, enabled: s.enabled });
const WAYPOINT_TEXT: Record<string, string> = Object.fromEntries(MED_WAYPOINTS);
/** 新增时编号留空 → 按默认计划的命名习惯自动生成(med-a01-0800) */
const finalId = (f: Form) => f.id.trim() || `med-${f.elder_id.toLowerCase()}-${f.time.replace(":", "")}`;
/** 与后端 zod 校验同一套规则, 先在页面上拦住明显不合法的输入(后端仍会再校验一遍) */
function validate(f: Form): string | null {
  if (!/^[\w-]{1,40}$/.test(finalId(f))) return "计划编号只能是 1–40 位字母、数字、下划线或连字符";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(f.time)) return "时间格式应为 HH:MM";
  const name = f.med_name.trim();
  if (!name || name.length > 30) return "药名为 1–30 字";
  if (f.slot.trim().length > 10) return "药盒格不超过 10 字";
  if (f.color.trim().length > 10) return "颜色不超过 10 字";
  return null;
}

interface Props {
  config: Slot<ConfigResp>;
  logs: Slot<MedLogsResp>;
  /** 编号 → 称呼(来自 /api/state?show_names=1; 家属及以上才有) */
  names: Record<string, string>;
  /** 新增 / 修改计划要护理及以上角色(PUT /api/med/schedules) */
  canEdit: boolean;
  roleText: string;
  refresh: () => Promise<void>;
}

export function Meds({ config, logs, names, canEdit, roleText, refresh }: Props) {
  const { busy, history, run } = useAction();
  // 表单初值 = 正在修改的计划, 或空表单; 每次换用 key 重新挂载, 让表单内部 useState 的初值跟着换
  const [formInit, setFormInit] = useState<{ key: string; form: Form; editing: boolean }>({ key: "new", form: EMPTY, editing: false });
  const nameOf = (id: unknown) => (typeof id === "string" && names[id]) || String(id ?? "-");
  const schedules = rows(config.item?.schedules);
  const logsRows = rows(logs.item?.items);
  const medText = (m: MedLog) => {
    if (m.scheduleId == null) return "手动触发（未关联计划）";
    const s = schedules.find((x) => x?.id === m.scheduleId);
    return s ? `${s.medName} · ${s.color}${s.slot}` : `计划 ${m.scheduleId}`;
  };
  const save = async (id: string, f: Form): Promise<boolean> => {
    const r = await run("保存服药计划", "med/schedules", {
      id, elder_id: f.elder_id, time: f.time, med_name: f.med_name.trim(), slot: f.slot.trim(), color: f.color.trim(), waypoint_id: f.waypoint_id, enabled: f.enabled,
    }, "已保存", { method: "PUT" });
    if (!r?.ok) return false;
    void refresh(); // 保存后刷新计划表与记录(下一次 5 s 轮询也会跟上)
    setFormInit({ key: `new-${Date.now()}`, form: { ...EMPTY, elder_id: f.elder_id }, editing: false });
    return true;
  };
  return (
    <div className="space-y-5">
      <section className="rounded-2xl border-2 border-slate-200 bg-white p-5">
        <h2 className="text-lg font-bold text-slate-800">服药记录（全部轮次）</h2>
        <p className="mt-0.5 text-sm text-slate-500">GET /api/med/logs?run=all · 每 5 秒刷新 · 状态: 已提醒 → 已确认 / 已升级 / 拒服 / 未送达</p>
        <div className="mt-3 overflow-x-auto">
          {logs.note ? (logs.note.kind === "loading" ? <Loading text={logs.note.text} /> : <Problem text={`服药记录读取失败: ${logs.note.text}`} />) : logsRows.length === 0 ? (
            <p className="text-slate-400">暂无记录</p>
          ) : (
            <table className={TABLE}>
              <thead><tr><th className={TH}>老人</th><th className={TH}>药名 · 药盒格</th><th className={TH}>状态</th><th className={TH}>提醒</th><th className={TH}>再提醒</th><th className={TH}>确认</th><th className={TH}>确认来源</th><th className={TH}>升级</th><th className={TH}>任务编号</th></tr></thead>
              <tbody>
                {logsRows.map((m, i) => (
                  <tr key={m.taskId ?? i} className="hover:bg-slate-50">
                    <td className={TD}>{nameOf(m.elderId)}</td>
                    <td className={TD}>{medText(m)}</td>
                    <td className={TD}><Pill tone={(MED_STATE_TONE[m.state] ?? "neutral") as Tone}>{label(MED_STATE_TEXT, m.state)}</Pill></td>
                    <td className={`${TD} whitespace-nowrap`}>{when(m.remindedAt)}</td>
                    <td className={`${TD} whitespace-nowrap`}>{when(m.reRemindedAt)}</td>
                    <td className={`${TD} whitespace-nowrap`}>{when(m.ackedAt)}</td>
                    <td className={TD}>{m.ackSource ? label(ACK_SOURCE_TEXT, m.ackSource) : "-"}</td>
                    <td className={`${TD} whitespace-nowrap`}>{when(m.escalatedAt)}</td>
                    <td className={`${TD} font-mono text-xs text-slate-500`}>{m.taskId}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="rounded-2xl border-2 border-slate-200 bg-white p-5">
        <h2 className="text-lg font-bold text-slate-800">服药计划</h2>
        <p className="mt-0.5 text-sm text-slate-500">GET /api/config 的 schedules · 最多 20 条 · 药名与药盒格只用于提醒话术</p>
        <div className="mt-3 overflow-x-auto">
          {config.note ? (config.note.kind === "loading" ? <Loading text={config.note.text} /> : <Problem text={`服药计划读取失败: ${config.note.text}`} />) : schedules.length === 0 ? (
            <p className="text-slate-400">暂无记录</p>
          ) : (
            <table className={TABLE}>
              <thead><tr><th className={TH}>编号</th><th className={TH}>老人</th><th className={TH}>时间</th><th className={TH}>药名</th><th className={TH}>药盒格</th><th className={TH}>递送位置</th><th className={TH}>启用</th>{canEdit && <th className={TH}>操作</th>}</tr></thead>
              <tbody>
                {schedules.map((s, i) => (
                  <tr key={s.id ?? i} className="hover:bg-slate-50">
                    <td className={`${TD} font-mono text-xs text-slate-500`}>{s.id}</td>
                    <td className={TD}>{nameOf(s.elderId)}</td>
                    <td className={`${TD} tabular-nums`}>{s.time}</td>
                    <td className={TD}>{s.medName}</td>
                    <td className={TD}>{s.color}{s.slot}</td>
                    <td className={TD}>{label(WAYPOINT_TEXT, s.waypointId)}</td>
                    <td className={TD}>{s.enabled ? <Pill tone="ok">启用</Pill> : <Pill tone="neutral">停用</Pill>}</td>
                    {canEdit && <td className={TD}><button type="button" className={BTN} disabled={busy} onClick={() => setFormInit({ key: `edit-${s.id ?? i}`, form: fromSchedule(s), editing: true })}>修改</button></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="rounded-2xl border-2 border-slate-200 bg-white p-5">
        <h2 className="text-lg font-bold text-slate-800">{formInit.editing ? "修改服药计划" : "新增服药计划"}</h2>
        {!canEdit ? (
          <p className="mt-2 text-slate-600">新增 / 修改服药计划需要护理及以上角色（当前：{roleText}）。</p>
        ) : (
          <>
            <ScheduleForm key={formInit.key} initial={formInit.form} editing={formInit.editing} busy={busy} nameOf={nameOf} onSave={save} />
            <OutcomeView history={history} />
          </>
        )}
      </section>
    </div>
  );
}

/** 新增 / 修改表单: PUT /api/med/schedules { id, elder_id, time, med_name, slot, color, waypoint_id, enabled } */
function ScheduleForm({ initial, editing, busy, nameOf, onSave }: { initial: Form; editing: boolean; busy: boolean; nameOf: (id: string) => string; onSave: (id: string, f: Form) => Promise<boolean> }) {
  const [form, setForm] = useState<Form>(initial);
  const [error, setError] = useState<string | null>(null);
  const setText = (k: TextKey, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const err = validate(form);
    setError(err);
    if (err) return;
    await onSave(finalId(form), form);
  };
  const field = (id: string, title: string, key: TextKey, props: InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label htmlFor={id} className="block">
      <span className="text-sm text-slate-600">{title}</span>
      <input id={id} className={`${FIELD} mt-1 block w-full`} value={form[key]} onChange={(e) => setText(key, e.target.value)} {...props} />
    </label>
  );
  return (
    <form onSubmit={(e) => void submit(e)} aria-busy={busy} className="mt-3">
      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
        {field("med-id", "计划编号（新增时留空自动生成）", "id", { maxLength: 40, placeholder: "例如 med-a01-0900" })}
        <label htmlFor="med-elder" className="block">
          <span className="text-sm text-slate-600">老人</span>
          <select id="med-elder" className={`${FIELD} mt-1 block w-full`} value={form.elder_id} onChange={(e) => setForm((f) => ({ ...f, elder_id: e.target.value }))}>
            {ELDERS.map((id) => <option key={id} value={id}>{nameOf(id)}（{id}）</option>)}
          </select>
        </label>
        {field("med-time", "提醒时间", "time", { type: "time", required: true })}
        {field("med-name", "药名（1–30 字）", "med_name", { maxLength: 30, required: true, placeholder: "例如 午餐后的药" })}
        {field("med-slot", "药盒格（不超过 10 字）", "slot", { maxLength: 10 })}
        {field("med-color", "颜色（不超过 10 字）", "color", { maxLength: 10 })}
        <label htmlFor="med-waypoint" className="block">
          <span className="text-sm text-slate-600">递送位置</span>
          <select id="med-waypoint" className={`${FIELD} mt-1 block w-full`} value={form.waypoint_id} onChange={(e) => setForm((f) => ({ ...f, waypoint_id: e.target.value }))}>
            {MED_WAYPOINTS.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select>
        </label>
        <label htmlFor="med-enabled" className="block self-end pb-2">
          <span className="text-sm text-slate-600">是否启用</span>
          <span className={`${FIELD} mt-1 flex items-center gap-2`}>
            <input id="med-enabled" type="checkbox" checked={form.enabled} onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))} />
            到点自动提醒
          </span>
        </label>
      </div>
      <div className="mt-4 flex flex-wrap gap-3">
        <button type="submit" className={BTN_PRIMARY} disabled={busy}>{editing ? "保存修改" : "保存新计划"}</button>
        {editing && <button type="button" className={BTN} disabled={busy} onClick={() => { setForm(initial); setError(null); }}>还原</button>}
      </div>
      {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}
    </form>
  );
}
