import { Outlet } from "react-router";
import { BottomNav } from "./bottom-nav";
import { UpdateBanner } from "@/components/feedback/update-banner";
import { HistoryTrail, useHistoryTrail } from "@/hooks/use-leave";

export function AppShell() {
  const stepsBack = useHistoryTrail();
  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <UpdateBanner />
      <div className="pb-[calc(var(--tt-nav-h)+0.75rem)]">
        <HistoryTrail value={stepsBack}>
          <Outlet />
        </HistoryTrail>
      </div>
      <BottomNav />
    </div>
  );
}
