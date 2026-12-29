import type { ReactNode } from "react";
import { Link } from "react-router";

interface StatCardProps {
  label: string;
  /** null when there is nothing to reckon the figure from: drawn as a dash, read out as "none yet" */
  value: string | number | null;
  trend?: "up" | "down" | "stable";
  icon?: ReactNode;
  to?: string;
}

function TrendIndicator({ trend }: { trend: "up" | "down" | "stable" }) {
  switch (trend) {
    case "up":
      return (
        <span className="flex items-center text-red-500 text-sm font-medium">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m18 15-6-6-6 6" />
          </svg>
          Up
        </span>
      );
    case "down":
      return (
        <span className="flex items-center text-green-500 text-sm font-medium">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
          Down
        </span>
      );
    case "stable":
      return (
        <span className="flex items-center text-gray-500 text-sm font-medium">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12h14" />
          </svg>
          Stable
        </span>
      );
  }
}

export function StatCard({ label, value, trend, icon, to }: StatCardProps) {
  const content = (
    <>
      <div className="flex items-center justify-between mb-2">
        <span className="text-sm text-gray-500 dark:text-gray-400">{label}</span>
        {icon && <div className="text-gray-400 dark:text-gray-500">{icon}</div>}
      </div>
      <div className="flex items-end justify-between">
        <span className="text-2xl font-bold text-gray-900 dark:text-gray-100">
          {value ?? (
            <>
              <span aria-hidden="true">—</span>
              <span className="sr-only">none yet</span>
            </>
          )}
        </span>
        {trend && <TrendIndicator trend={trend} />}
      </div>
    </>
  );

  if (to) {
    return (
      <Link
        to={to}
        className="block bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4 hover:border-blue-400 dark:hover:border-blue-500 transition-colors active:bg-gray-50 dark:active:bg-gray-700"
      >
        {content}
      </Link>
    );
  }

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border dark:border-gray-700 p-4">
      {content}
    </div>
  );
}
