import { useEffect } from 'react';
import { Search, X } from 'lucide-react';
import { isGoldSymbol } from '../../utils/chartHelpers';

const INSTRUMENTS = [
  { ticker: 'XAUUSD', name: 'Spot Gold / US Dollar', exchange: 'COMMODITY', badge: 'SPOT GOLD' },
  { ticker: 'GOLD', name: 'Gold Spot Alias (XAU/USD)', exchange: 'COMMODITY', badge: 'GOLD' },
  { ticker: 'BTC', name: 'Bitcoin / US Dollar (Binance)', exchange: 'CRYPTO', badge: 'CRYPTO' },
];

export default function SymbolSearchModal({
  isOpen, onClose, onSelect, filter, onFilterChange, selectedSymbol,
}) {
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const q = String(filter || '').trim().toLowerCase();
  const visible = INSTRUMENTS.filter((item) => {
    if (!q) return true;
    return item.ticker.toLowerCase().includes(q) || item.name.toLowerCase().includes(q);
  });

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && visible.length > 0) {
      onSelect(visible[0].ticker);
      onFilterChange('');
    }
  };

  return (
    <div
      style={{
        position: 'absolute', top: 'calc(100% + 4px)', left: 0,
        width: 'min(90vw, 320px)', backgroundColor: '#0F172A',
        border: '1px solid rgba(99,102,241,0.4)', borderRadius: 8, padding: 8,
        zIndex: 300, boxShadow: '0 16px 36px rgba(0,0,0,0.85)',
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div style={{ position: 'relative', marginBottom: 8 }}>
        <Search size={13} style={{ position: 'absolute', left: 10, top: 10, color: '#64748B' }} />
        <input
          type="text"
          placeholder="Filter XAUUSD, GOLD, BTC..."
          value={filter}
          onChange={(e) => onFilterChange(e.target.value)}
          autoFocus
          onKeyDown={handleKeyDown}
          style={{
            width: '100%', padding: '7px 10px 7px 30px', borderRadius: 6,
            border: '1px solid rgba(99,102,241,0.25)', background: '#090C18',
            color: '#fff', fontSize: '0.78rem', outline: 'none', boxSizing: 'border-box',
          }}
        />
        {filter && (
          <button
            type="button"
            onClick={() => onFilterChange('')}
            style={{
              position: 'absolute', right: 8, top: 7,
              background: 'transparent', border: 'none', color: '#9CA3AF', cursor: 'pointer',
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>

      <div style={{ fontSize: '0.65rem', color: '#64748B', fontWeight: 700, padding: '4px 8px', letterSpacing: '0.05em' }}>
        GOLD &amp; BITCOIN INSTRUMENTS
      </div>

      <div style={{ maxHeight: 240, overflowY: 'auto' }}>
        {visible.length === 0 && (
          <div style={{ padding: '12px 8px', fontSize: '0.74rem', color: '#64748B', textAlign: 'center' }}>
            Only XAUUSD, GOLD, and BTC are supported.
          </div>
        )}
        {visible.map((item) => {
          const isGold = isGoldSymbol(item.ticker);
          const isBtc = item.ticker === 'BTC';
          const themeColor = isGold ? '#FACC15' : '#F59E0B';
          const bgActive = isGold ? 'rgba(250,204,21,0.18)' : 'rgba(245,158,11,0.2)';
          const bgHover = isGold ? 'rgba(250,204,21,0.12)' : 'rgba(245,158,11,0.15)';
          const badgeBg = isGold ? 'rgba(250,204,21,0.15)' : 'rgba(245,158,11,0.15)';
          const active = selectedSymbol === item.ticker;

          return (
            <div
              key={item.ticker}
              onClick={() => { onSelect(item.ticker); onFilterChange(''); }}
              style={{
                padding: '8px 10px', borderRadius: 6, fontSize: '0.76rem', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                borderBottom: '1px solid rgba(255,255,255,0.04)',
                backgroundColor: active ? bgActive : 'transparent',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = bgHover; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = active ? bgActive : 'transparent'; }}
            >
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                <span style={{ fontWeight: 800, color: themeColor, fontFamily: 'JetBrains Mono, monospace' }}>
                  {isGold ? `🥇 ${item.ticker}` : (isBtc ? '₿ BTC / USD' : item.ticker)}
                </span>
                <span style={{ fontSize: '0.68rem', color: '#94A3B8' }}>{item.name}</span>
              </div>
              <span style={{
                fontSize: '0.62rem', padding: '2px 6px', borderRadius: 4,
                backgroundColor: badgeBg, color: themeColor, fontWeight: 700,
              }}>
                {item.badge}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
