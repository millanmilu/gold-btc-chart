import React, { useEffect, useState } from 'react';
import { Toaster } from 'react-hot-toast';
import { Keyboard } from 'lucide-react';
import useStore from './store/useStore';
import { useWebSocket } from './hooks/useWebSocket';
import { isGoldSymbol } from './utils/chartHelpers';
import ErrorBoundary from './components/ErrorBoundary';
import LiveChartView from './components/LiveChartView';
import ThemeToggle from './components/ThemeToggle';
import KeymapModal from './components/KeymapModal';

const HEADER_ASSETS = [
  { symbol: 'XAUUSD', label: 'XAU / USD', sub: 'Spot Gold', accent: '#FACC15', bgActive: 'rgba(250, 204, 21, 0.14)', borderActive: 'rgba(250, 204, 21, 0.45)' },
  { symbol: 'BTC', label: 'BTC / USD', sub: 'Bitcoin', accent: '#F59E0B', bgActive: 'rgba(245, 158, 11, 0.14)', borderActive: 'rgba(245, 158, 11, 0.45)' },
];

function AssetSwitcherPill({ asset }) {
  const quote = useStore((s) => s.livePrices[asset.symbol]);
  const selectedSymbol = useStore((s) => s.selectedSymbol);
  const setSelectedSymbol = useStore((s) => s.setSelectedSymbol);

  const isSelected = asset.symbol === 'XAUUSD'
    ? isGoldSymbol(selectedSymbol)
    : selectedSymbol === asset.symbol;

  const price = quote?.price;
  const pct = quote?.change_pct;
  const hasPct = pct != null && isFinite(Number(pct));
  const up = hasPct ? Number(pct) >= 0 : null;

  const formattedPrice = price != null && isFinite(Number(price)) && Number(price) > 0
    ? `$${Number(price).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '—';

  return (
    <button
      type="button"
      onClick={() => setSelectedSymbol(asset.symbol)}
      className={`asset-pill${isSelected ? ' active' : ''}`}
      style={isSelected ? { background: asset.bgActive, borderColor: asset.borderActive } : undefined}
      title={`Switch chart to ${asset.sub} (${asset.symbol})`}
    >
      <span className="asset-pill-dot" style={{ background: asset.accent }} />
      <span className="asset-pill-name" style={isSelected ? { color: asset.accent } : undefined}>
        {asset.label}
      </span>
      <span className="asset-pill-price">{formattedPrice}</span>
      {hasPct && (
        <span className="asset-pill-chg" style={{ color: up ? '#10B981' : '#EF5350' }}>
          {up ? '+' : ''}{Number(pct).toFixed(2)}%
        </span>
      )}
    </button>
  );
}

function BottomStatusBar() {
  const wsConnected = useStore((s) => s.wsConnected);
  const selectedSymbol = useStore((s) => s.selectedSymbol || 'XAUUSD');
  const selectedLivePrice = useStore((s) => s.livePrices[selectedSymbol]);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  const isGold = isGoldSymbol(selectedSymbol);
  const utc = now.toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const ist = now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

  const tickAge = Number.isFinite(selectedLivePrice?.receivedAt)
    ? Math.max(0, (now.getTime() - selectedLivePrice.receivedAt) / 1000)
    : Infinity;
  const fresh = wsConnected && tickAge <= 60;
  const explicitClosed = isGold && selectedLivePrice?.is_live === false;

  const phaseLabel = isGold
    ? (explicitClosed ? 'XAU/USD · MARKET CLOSED' : fresh ? 'XAU/USD · LIVE SPOT' : 'XAU/USD · 24/5 SPOT')
    : (fresh ? 'BTC/USD · 24/7 LIVE' : 'BTC/USD · 24/7 CRYPTO');
  const phaseColor = explicitClosed ? '#F59E0B' : (fresh ? '#10B981' : '#F59E0B');

  const feedLabel = !wsConnected
    ? 'Reconnecting stream…'
    : Number.isFinite(tickAge)
      ? `Tick ${Math.floor(tickAge)}s ago · ${isGold ? 'Biquote' : 'Binance'}`
      : 'Connected · awaiting tick';

  return (
    <div className="pro-status-bar">
      <span>
        <span style={{ color: phaseColor, fontWeight: 700 }}>●</span> {phaseLabel}
      </span>
      <span className="status-clocks">{utc} UTC · {ist} IST</span>
      <span style={{ color: fresh ? '#10B981' : '#F59E0B' }}>
        ● {feedLabel}
      </span>
    </div>
  );
}

export default function App() {
  useWebSocket();
  const theme = useStore((s) => s.theme);
  const [showKeymapModal, setShowKeymapModal] = useState(false);

  useEffect(() => {
    try {
      const next = theme === 'light' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      document.documentElement.style.colorScheme = next;
    } catch {}
  }, [theme]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if ((e.key === '?' || (e.shiftKey && e.key === '/')) && !isInput) {
        e.preventDefault();
        setShowKeymapModal((prev) => !prev);
      } else if (e.key === 'Escape') {
        setShowKeymapModal(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const isLight = theme === 'light';
  return (
    <div className="app-shell" data-theme={theme}>
      <Toaster
        position="top-right"
        toastOptions={{
          style: isLight
            ? { background: '#ffffff', color: '#0F172A', border: '1px solid rgba(99,102,241,0.3)' }
            : { background: '#0F172A', color: '#F0F0FF', border: '1px solid rgba(99,102,241,0.3)' },
        }}
      />
      <KeymapModal isOpen={showKeymapModal} onClose={() => setShowKeymapModal(false)} />

      <header className="pro-top-bar">
        <div className="brand-mark">
          <span className="brand-badge">XAU·BTC</span>
          <span className="brand-title">PRO CHART</span>
        </div>

        <nav className="asset-switcher no-scrollbar" aria-label="Primary Instruments">
          {HEADER_ASSETS.map((asset) => (
            <AssetSwitcherPill key={asset.symbol} asset={asset} />
          ))}
        </nav>

        <div className="top-bar-actions">
          <ThemeToggle />
          <button
            type="button"
            className="keymap-trigger"
            onClick={() => setShowKeymapModal(true)}
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
          >
            <Keyboard size={15} />
          </button>
        </div>
      </header>

      <div className="app-body">
        <main className="app-main">
          <ErrorBoundary>
            <LiveChartView />
          </ErrorBoundary>
        </main>
      </div>

      <BottomStatusBar />
    </div>
  );
}
