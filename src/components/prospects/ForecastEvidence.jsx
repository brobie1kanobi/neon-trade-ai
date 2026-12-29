import React from "react";
import { LineChart, Sparkles } from "lucide-react";

const STATUS = {
  supported: { label: "Track record supports it", cls: "text-green-600 dark:text-green-400" },
  building: { label: "Track record still building", cls: "text-amber-600 dark:text-amber-400" },
  weak: { label: "Track record weak, not used", cls: "text-red-600 dark:text-red-400" },
};

export default function ForecastEvidence({ prospect }) {
  const ev = prospect?.forecast_evidence;
  const move = Number(prospect?.predicted_move_pct || 0);
  if (!move) return null; // never show a placeholder forecast
  const st = STATUS[ev?.status] || STATUS.building;

  return (
    <div className="p-3 rounded-lg border border-gray-200 dark:border-gray-700 text-xs space-y-1">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 font-semibold">
          <LineChart className="w-3.5 h-3.5" /> AI forecast (estimate)
        </span>
        <span className={move >= 0 ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400"}>
          {move >= 0 ? "+" : ""}{move.toFixed(2)}% in {prospect.timing_window || "4h"}
        </span>
      </div>
      <p className={st.cls}>
        {st.label}
        {ev?.resolved ? ` · ${Math.round((ev.hit_rate || 0) * 100)}% right on ${ev.resolved} past forecasts` : ` · ${ev?.resolved || 0}/8 forecasts scored`}
        {ev?.avg_actual_on_up_calls != null ? ` · avg real move on up-calls ${ev.avg_actual_on_up_calls}%` : ""}
      </p>
      {prospect.promotion_reason && (
        <p className="flex items-start gap-1 text-gray-600 dark:text-gray-300">
          <Sparkles className="w-3 h-3 mt-0.5 shrink-0" /> {prospect.promotion_reason}
        </p>
      )}
      {prospect.allowed_runup_pct != null && (
        <p className="text-gray-500 dark:text-gray-400">
          Entry band: up to +{prospect.allowed_runup_pct}% above the 24h open ({prospect.entry_band_basis === "volatility" ? "based on this asset's volatility" : "default, volatility unavailable"})
        </p>
      )}
    </div>
  );
}