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

export const suitGroupsTotal = (groups) => groups.reduce((sum, g) => sum + r2(Number(g.suits) * Number(g.suit_rate)), 0);

export function suitPayload(groups) {
  return {
    suit_groups: groups.map((g, i) => ({ group: i + 1, suits: Number(g.suits), suit_rate: Number(g.suit_rate) })),
    lines: groups.flatMap((g, i) => g.lines
      .filter((l) => Number(l.quantity) > 0)
      .map((l) => ({ product_id: Number(l.product_id), quantity: Number(l.quantity), rate_unit: 'yard', suit_group: i + 1 }))),
  };
}

export default function SuitPanel({ products, groups, onChange }) {
  const setNames = [...new Set(products.filter((p) => p.set_name).map((p) => p.set_name))];
  const [form, setForm] = useState({ set_name: '', type: 'three', suits: '', rate: '', yards: { ...SUIT_TYPES.three.yards } });
  const [error, setError] = useState('');
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const setYards = (part) => (e) => setForm((f) => ({ ...f, yards: { ...f.yards, [part]: e.target.value } }));
  const pickType = (type) => setForm((f) => ({ ...f, type, yards: { ...SUIT_TYPES[type].yards } }));

  function fill() {
    setError('');
    const suits = Number(form.suits);
    if (!form.set_name) { setError('Select a set'); return; }
    if (!(suits > 0)) { setError('Enter how many suits'); return; }
    if (!(Number(form.rate) > 0)) { setError('Enter the rate of one suit'); return; }
    const lines = [];
    for (const part of PARTS) {
      const perSuit = Number(form.yards[part]);
      if (!(perSuit > 0)) continue;
      const product = products.find((p) => p.set_name === form.set_name && p.part === part);
      if (!product) { setError(`${form.set_name} has no ${PART_LABEL[part]} product`); return; }
      lines.push({ product_id: String(product.id), part, quantity: String(r2(suits * perSuit)) });
    }
    if (!lines.length) { setError('Enter the yards of at least one part'); return; }
    onChange([...groups, { key: Date.now(), set_name: form.set_name, suits: String(suits), suit_rate: form.rate, lines }]);
    setForm((f) => ({ ...f, suits: '', rate: '' }));
  }

  const updateLine = (gi, li, quantity) => onChange(groups.map((g, i) => (i !== gi ? g : {
    ...g, lines: g.lines.map((l, j) => (j === li ? { ...l, quantity } : l)),
  })));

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
              <input type="number" min="0" step="any" inputMode="decimal" placeholder="Suits" className={inputClass} value={form.suits} onChange={set('suits')} />
              <input type="number" min="0" step="0.01" inputMode="decimal" placeholder="Rate / suit" className={inputClass} value={form.rate} onChange={set('rate')} />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {PARTS.map((part) => (
              <label key={part} className="block text-xs text-slate-500">
                {PART_LABEL[part]} yd per suit
                <input type="number" min="0" step="any" inputMode="decimal" className={`${inputClass} mt-1`} value={form.yards[part]} onChange={setYards(part)} />
              </label>
            ))}
          </div>
          {error && <div className="text-xs text-red-600">{error}</div>}
          <Button variant="secondary" onClick={fill}>Fill</Button>
        </>
      )}

      {groups.map((g, gi) => (
        <div key={g.key} className="space-y-2 border border-slate-300 p-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-medium">{g.set_name} · {qty(g.suits)} suit × {money(g.suit_rate)}</div>
              <div className="text-sm font-semibold">{money(r2(Number(g.suits) * Number(g.suit_rate)))}</div>
            </div>
            <button type="button" className="text-sm text-red-600" onClick={() => onChange(groups.filter((_, i) => i !== gi))}>Remove</button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {g.lines.map((l, li) => {
              const product = products.find((p) => String(p.id) === l.product_id);
              const short = product && Number(l.quantity) > Number(product.stock_qty);
              return (
                <label key={l.part} className="block text-xs text-slate-500">
                  {PART_LABEL[l.part]} (yards)
                  <input type="number" min="0.01" step="any" inputMode="decimal" className={`${inputClass} mt-1`} value={l.quantity} onChange={(e) => updateLine(gi, li, e.target.value)} />
                  <span className={short ? 'text-red-600' : ''}>Available: {qty(product?.stock_qty)} yd</span>
                </label>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}