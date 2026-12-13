import { useMemo } from 'react';
import { INDICATOR_DEFINITIONS } from '../indicatorDefinitions';
import { getEngineFallbackId } from '../indicatorSettingsSchema';

export function useIndicatorGroups(activeIndicators, indicatorOverrides, interval, customIndicators = []) {
  // Resolve active catalog definitions once (shared by overlays, zones, markers).
  // TradingView parity: flat overrides split into inputs (engine params) +
  // style (`__color`, `__lineWidth`, `__sub_{i}_color`) + visibility
  // (`__vis_{interval} === false` hides on that timeframe).
  const resolvedActive = useMemo(() => {
    const normIv = String(interval || '').toLowerCase();
    return activeIndicators
      .map(id => {
        const def = [...INDICATOR_DEFINITIONS, ...customIndicators].find(item => item.id === id);
        if (!def) return null;
        const overrides = indicatorOverrides[id];
        if (!overrides || !Object.keys(overrides).length) return def;
        // Visibility gate
        for (const [k, v] of Object.entries(overrides)) {
          if (k.toLowerCase() === `__vis_${normIv}` && v === false) return null;
        }
        const inputs = {};
        const stylePatch = {};
        for (const [k, v] of Object.entries(overrides)) {
          if (k.startsWith('__')) stylePatch[k] = v;
          else inputs[k] = v;
        }
        let next = { ...def, params: { ...(def.params || {}), ...inputs } };
        // Engine fallback: legacy field-based indicators recompute via the
        // client engine when the user customized inputs (else server field).
        if (!next.engineId && Object.keys(inputs).length) {
          const fb = getEngineFallbackId(next.id);
          if (fb) next = { ...next, engineId: fb };
        }
        if (stylePatch.__color) next = { ...next, color: stylePatch.__color };
        if (stylePatch.__lineWidth != null) next = { ...next, lineWidth: stylePatch.__lineWidth };
        if (stylePatch.__lineStyle != null) next = { ...next, lineStyle: stylePatch.__lineStyle };
        const subKeys = Object.keys(stylePatch).filter((k) => k.startsWith('__sub_'));
        if (subKeys.length && (next.subLines || next.levels)) {
          const applySubs = (list) => list.map((sub, i) => {
            const c = stylePatch[`__sub_${i}_color`];
            return c ? { ...sub, color: c } : sub;
          });
          if (next.subLines) next = { ...next, subLines: applySubs(next.subLines) };
          if (next.levels) next = { ...next, levels: applySubs(next.levels) };
        }
        return next;
      })
      .filter(Boolean);
  }, [activeIndicators, indicatorOverrides, interval, customIndicators]);

  // Filter active indicators to overlays (exclude oscillators, SMC, and volume profile).
  const overlayIndicators = useMemo(() => {
    return resolvedActive
      .filter(item => !['oscillator', 'smc', 'profile'].includes(item.type));
  }, [resolvedActive]);

  // Market Structure / SMC overlays are rendered separately from the price legend.
  const smcIndicators = useMemo(() => {
    return resolvedActive
      .filter(item => item.type === 'smc' && item.id !== 'smc_pro');
  }, [resolvedActive]);

  return { resolvedActive, overlayIndicators, smcIndicators };
}
