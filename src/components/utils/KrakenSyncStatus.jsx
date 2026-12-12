import React from "react";
import { CheckCircle2, AlertTriangle } from "lucide-react";
import { useKrakenWebSocket } from "@/components/providers/KrakenWebSocketProvider";
import { useSettings } from "@/components/utils/SettingsContext";

function fmt(ts) {
  if (!ts) return "never";
  return new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export default function KrakenSyncStatus() {
  const { settings } = useSettings();
  const { balanceVerified, lastVerifiedAt, lastRestFetchTime } = useKrakenWebSocket();
  if (settings?.sim_trading_mode !== false || !lastRestFetchTime) return null;

  return balanceVerified ? (
    <div className="flex items-center gap-1 text-xs text-green-400" title={`Verified by Kraken at ${fmt(lastVerifiedAt)}`}>
      <CheckCircle2 className="w-3.5 h-3.5" />
      <span className="hidden sm:inline">Kraken verified · {fmt(lastVerifiedAt)}</span>
    </div>
  ) : (
    <div className="flex items-center gap-1 text-xs text-amber-400" title="Kraken is unreachable. Showing the last known balance, not a current one.">
      <AlertTriangle className="w-3.5 h-3.5" />
      <span className="hidden sm:inline">Unverified · last sync {fmt(lastVerifiedAt)}</span>
    </div>
  );
}