import React from "react";
import { useKrakenWebSocket } from "@/components/providers/KrakenWebSocketProvider";

const fmt = (v) => `${v >= 0 ? '+' : '-'}$${Math.abs(v || 0).toFixed(2)}`;
const tone = (v) => (v > 0 ? 'text-green-500' : v < 0 ? 'text-red-500' : '');

function Metric({ label, value, note }) {
  return (
    <div className="text-center min-w-[130px]">
      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>{label}</p>
      {value == null
        ? <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Not available</p>
        : <p className={`text-sm font-semibold ${tone(value)}`}>{fmt(value)}</p>}
      {note && <p className="text-[10px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>{note}</p>}
    </div>
  );
}

export default function LivePnlBreakdown() {
  const { krakenPnL } = useKrakenWebSocket();
  if (!krakenPnL?.success) return null;
  return (
    <div className="flex items-start justify-center gap-4 flex-wrap pt-3 border-t" style={{ borderColor: 'var(--border-color)' }}>
      <Metric label="Realized PnL" value={krakenPnL.realized_pnl} note={krakenPnL.realized_basis ? `Fees incl. • ${krakenPnL.realized_basis}` : 'Fees included'} />
      <Metric label="Unrealized PnL" value={krakenPnL.unrealized_pnl} note={`Open positions (${(krakenPnL.unrealized_pnl_pct || 0).toFixed(1)}%)`} />
      <Metric label="Account Lifetime" value={krakenPnL.account_lifetime} note={krakenPnL.account_lifetime == null ? 'Kraken funding history incomplete' : 'Value vs. net deposits'} />
    </div>
  );
}