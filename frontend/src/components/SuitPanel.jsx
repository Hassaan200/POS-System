import { useState } from 'react';
import { Button, inputClass } from './ui.jsx';
import { money, qty } from '../lib/format.js';

const PARTS = ['front', 'back', 'dupatta'];
const PART_LABEL = { front: 'Front / Shirt', back: 'Back', dupatta: 'Dupatta' };
const SUIT_TYPES = {
  three: { label: '3-piece (Front, Back, Dupatta)', yards: { front: '1', back: '1', dupatta: '3' } },
  two: { label: '2-piece (Shirt, Dupatta)', yards: { front: '2', back: '0', dupatta: '2.5' } },
};

const r2 = (n) => Math.round(n * 100) / 100;
const newKey = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

export const suitsTotal = (suits) => suits.reduce((sum, s) => sum + Number(s.rate || 0), 0);

export function suitPayload(suits, products) {
  const findProduct = (set, part) => products.find((p) => p.set_name === set && p.part === part);
  const lines = [];
  const suit_groups = suits.map((suit, i) => {
    for (const part of PARTS) {
      const yards = Number(suit.yards[part]);
      const product = findProduct(suit.set_name, part);
      if (yards > 0 && product) lines.push({ product_id: product.id, quantity: yards, rate_unit: 'yard', suit_group: i + 1 });
    }
    return { group: i + 1, suits: 1, suit_rate: Number(suit.rate) };
  });
  return { suit_groups, lines };
}

export function suitsFromSale(saleLines) {
  const groups = new Map();
  for (const line of saleLines) {
    if (line.suit_group == null) continue;
    if (!groups.has(line.suit_group)) groups.set(line.suit_group, []);
    groups.get(line.suit_group).push(line);
  }
  const suits = [];
  for (const lines of groups.values()) {
    const count = Math.max(1, Math.round(Number(lines[0].suits)));
    for (let n = 0; n < count; n += 1) {
      const yards = { front: '', back: '', dupatta: '' };
      for (const line of lines) {
        const total = Number(line.quantity);
        const each = r2(total / count);
        yards[line.part] = String(n === count - 1 ? r2(total - each * (count - 1)) : each);
      }
      suits.push({ key: newKey(), set_name: lines[0].set_name, rate: String(Number(lines[0].suit_rate)), yards });
    }
  }
  return suits;
}

export default function SuitPanel({ products, suits, onChange, returned = {} }) {
  const setNames = [...new Set(products.filter((p) => p.set_name).map((p) => p.set_name))];
  const [form, setForm] = useState({ set_name: '', type: 'three', count: '', rate: '', yards: { ...SUIT_TYPES.three.yards } });
  const [error, setError] = useState('');
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const setYards = (part) => (e) => setForm((f) => ({ ...f, yards: { ...f.yards, [part]: e.target.value } }));
  const pickType = (type) => setForm((f) => ({ ...f, type, yards: { ...SUIT_TYPES[type].yards } }));

  function fill() {
    setError('');
    const count = Math.floor(Number(form.count));
    if (!form.set_name) { setError('Select a set'); return; }
    if (!(count > 0) || count > 1500) { setError('Enter how many suits (1 to 1500)'); return; }
    if (!(Number(form.rate) > 0)) { setError('Enter the rate of one suit'); return; }
    if (!PARTS.some((part) => Number(form.yards[part]) > 0)) { setError('Enter the yards of at least one part'); return; }
    const rows = Array.from({ length: count }, () => ({
      key: newKey(), set_name: form.set_name, rate: form.rate, yards: { ...form.yards },
    }));
    onChange([...suits, ...rows]);
    setForm((f) => ({ ...f, count: '', rate: '' }));
  }

  const updateSuit = (index, patch) => onChange(suits.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  const updateYards = (index, part, value) => updateSuit(index, { yards: { ...suits[index].yards, [part]: value } });

  const totals = {};
  for (const suit of suits) {
    for (const part of PARTS) {
      const product = products.find((p) => p.set_name === suit.set_name && p.part === part);
      if (!product) continue;
      const entry = totals[product.id] ?? { label: `${suit.set_name} ${PART_LABEL[part]}`, used: 0, available: Number(product.stock_qty) + Number(returned[product.id] ?? 0) };
      entry.used += Number(suit.yards[part] || 0);
      totals[product.id] = entry;
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-slate-300 p-3">
      <div className="text-sm font-medium">Sell by suit</div>
      {setNames.length === 0 ? (
        <div className="text-sm text-slate-500">No sets yet. Create a set in Products first.</div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <select className={inputClass} value={form.set_name} onChange={set('set_name')}>
              <option value="">Select set</option>
              {setNames.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <select className={inputClass} value={form.type} onChange={(e) => pickType(e.target.value)}>
              {Object.entries(SUIT_TYPES).map(([k, t]) => <option key={k} value={k}>{t.label}</option>)}
            </select>
            <div className="grid grid-cols-2 gap-2">
              <input type="number" min="1" step="1" inputMode="numeric" placeholder="How many suits" className={inputClass} value={form.count} onChange={set('count')} />
              <input type="number" min="0" step="0.01" inputMode="decimal" placeholder="Rate / suit" className={inputClass} value={form.rate} onChange={set('rate')} />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {PARTS.map((part) => (
              <label key={part} className="block text-xs text-slate-500">
                {PART_LABEL[part]} yd
                <input type="number" min="0" step="any" inputMode="decimal" className={`${inputClass} mt-1`} value={form.yards[part]} onChange={setYards(part)} />
              </label>
            ))}
          </div>
          {error && <div className="text-xs text-red-600">{error}</div>}
          <Button variant="secondary" onClick={fill}>Fill</Button>
          <div className="text-xs text-slate-500">Fill makes one row per suit. Then change the yards or the rate of any suit on its own row.</div>
        </>
      )}

      {suits.length > 0 && (
        <div className="space-y-2">
          <div className="hidden grid-cols-[2rem_1fr_repeat(4,6rem)_2rem] gap-2 px-1 text-xs text-slate-500 sm:grid">
            <span>#</span><span>Set</span><span>Front</span><span>Back</span><span>Dupatta</span><span>Rate</span><span />
          </div>
          {suits.map((suit, i) => (
            <div key={suit.key} className="grid grid-cols-3 items-end gap-2 border border-slate-200 p-2 sm:grid-cols-[2rem_1fr_repeat(4,6rem)_2rem] sm:items-center sm:border-0 sm:p-0">
              <div className="col-span-3 flex items-center justify-between text-sm sm:col-span-2 sm:contents">
                <span className="text-slate-500">{i + 1}</span>
                <span className="font-medium sm:truncate">{suit.set_name}</span>
                <button type="button" className="text-red-600 sm:hidden" onClick={() => onChange(suits.filter((_, j) => j !== i))}>Remove</button>
              </div>
              {PARTS.map((part) => (
                <label key={part} className="block text-xs text-slate-500 sm:text-[0px]">
                  {PART_LABEL[part]}
                  <input type="number" min="0" step="any" inputMode="decimal" aria-label={PART_LABEL[part]} className={`${inputClass} mt-1 sm:mt-0`} value={suit.yards[part]} onChange={(e) => updateYards(i, part, e.target.value)} />
                </label>
              ))}
              <label className="block text-xs text-slate-500 sm:text-[0px]">
                Rate
                <input type="number" min="0" step="0.01" inputMode="decimal" aria-label="Rate" className={`${inputClass} mt-1 sm:mt-0`} value={suit.rate} onChange={(e) => updateSuit(i, { rate: e.target.value })} />
              </label>
              <button type="button" aria-label="Remove suit" className="hidden text-red-600 sm:block" onClick={() => onChange(suits.filter((_, j) => j !== i))}>×</button>
            </div>
          ))}
          <div className="space-y-1 border-t border-slate-200 pt-2 text-sm">
            <div className="font-semibold">{suits.length} suit · {money(suitsTotal(suits))}</div>
            {Object.values(totals).map((t) => (
              <div key={t.label} className={`text-xs ${t.used > t.available ? 'text-red-600' : 'text-slate-500'}`}>
                {t.label}: {qty(r2(t.used))} yd of {qty(t.available)} available
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}