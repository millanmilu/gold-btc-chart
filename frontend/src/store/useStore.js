import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { normalizeInterval, isGoldSymbol } from '../utils/chartHelpers';

function normalizeSymbol(sym) {
  const s = String(sym ?? '').toUpperCase().trim();
  if (s === 'XAUUSD' || s === 'GOLD' || s === 'XAU') return s;
  if (s === 'BTC' || s === 'BTCUSD' || s === 'BTCUSDT') return 'BTC';
  return 'XAUUSD';
}

const useStore = create(
  persist(
    (set) => ({
      selectedSymbol: 'XAUUSD',
      selectedInterval: '1m',
      theme: 'dark',

      setSelectedSymbol: (symbol) => set((state) => {
        const nextSym = normalizeSymbol(symbol);
        const nextInterval = (isGoldSymbol(nextSym) && (state.selectedInterval === '1s' || state.selectedInterval === '30s'))
          ? '1m'
          : state.selectedInterval;
        return { selectedSymbol: nextSym, selectedInterval: nextInterval };
      }),

      setSelectedInterval: (iv) =>
        set((s) => {
          const clean = normalizeInterval(iv, '1m');
          const safeIv = (isGoldSymbol(s.selectedSymbol) && (clean === '1s' || clean === '30s')) ? '1m' : clean;
          const updatedPrices = { ...s.livePrices };
          Object.keys(updatedPrices).forEach((k) => {
            if (updatedPrices[k]) {
              updatedPrices[k] = { ...updatedPrices[k], liveCandle: undefined, liveCandleReceivedAt: undefined };
            }
          });
          return { selectedInterval: safeIv, livePrices: updatedPrices };
        }),

      setTheme: (theme) => {
        const next = theme === 'light' ? 'light' : 'dark';
        try {
          document.documentElement.setAttribute('data-theme', next);
          document.documentElement.style.colorScheme = next;
        } catch {}
        set({ theme: next });
      },

      toggleTheme: () =>
        set((s) => {
          const next = s.theme === 'light' ? 'dark' : 'light';
          try {
            document.documentElement.setAttribute('data-theme', next);
            document.documentElement.style.colorScheme = next;
          } catch {}
          return { theme: next };
        }),

      wsConnected: false,
      setWsConnected: (val) => set({ wsConnected: val }),
      wsLiveData: false,
      setWsLiveData: (val) => set({ wsLiveData: val }),
      livePrices: {},
      setLivePrice: (ticker, payload) =>
        set((s) => {
          const prev = s.livePrices[ticker] || {};
          const liveCandle = payload.liveCandle !== undefined ? payload.liveCandle : prev.liveCandle;
          const liveCandleReceivedAt = payload.liveCandle !== undefined
            ? Date.now()
            : prev.liveCandleReceivedAt;
          return {
            livePrices: {
              ...s.livePrices,
              [ticker]: {
                ...prev,
                ...payload,
                liveCandle,
                liveCandleReceivedAt,
                receivedAt: Date.now(),
              },
            },
          };
        }),
    }),
    {
      name: 'gold-btc-chart-store',
      partialize: (state) => ({
        theme: state.theme,
        selectedSymbol: state.selectedSymbol,
        selectedInterval: state.selectedInterval,
      }),
    }
  )
);

export default useStore;
