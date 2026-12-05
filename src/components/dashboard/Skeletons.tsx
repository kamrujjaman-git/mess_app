interface SummaryCardSkeletonProps {
    count?: number;
}

export function SummaryCardSkeleton({ count = 4 }: SummaryCardSkeletonProps) {
    return (
        <section aria-label="Overview loading" aria-busy="true">
            <header className="mb-5">
                <div className="h-7 w-32 animate-pulse rounded-full bg-container/70" />
                <div className="mt-2 h-4 w-64 max-w-full animate-pulse rounded-full bg-container/60" />
            </header>
            <div className="overview-cards-strip -mx-4 grid grid-cols-1 gap-3 px-4 min-[420px]:grid-cols-2 sm:mx-0 sm:gap-4 sm:px-0 lg:grid-cols-3">
                {Array.from({ length: count }).map((_, index) => (
                    <div
                        key={index}
                        className="clay-card animate-pulse w-full rounded-2xl border border-subtle/70 bg-container/60 p-3.5 shadow-sm sm:p-5"
                    >
                        <div className="mb-3 flex items-center justify-between gap-2">
                            <div className="h-4 w-24 rounded-full bg-container/70" />
                            <div className="h-10 w-10 rounded-2xl bg-container/70" />
                        </div>
                        <div className="h-9 w-32 rounded-full bg-container/70" />
                        <div className="mt-2 h-3 w-24 rounded-full bg-container/70" />
                    </div>
                ))}
            </div>
        </section>
    );
}

export function LogCardSkeleton() {
    return (
        <div className="space-y-4">
            <header className="flex animate-pulse items-center justify-between gap-3">
                <div>
                    <div className="h-6 w-40 rounded-full bg-container/70" />
                    <div className="mt-2 h-4 w-64 max-w-full rounded-full bg-container/60" />
                </div>
                <div className="h-6 w-16 rounded-full bg-kpi-sage" />
            </header>
            <div className="clay-card animate-pulse min-w-0 overflow-hidden">
                <ul className="flex flex-col gap-2 px-2 py-2 sm:px-4">
                    {Array.from({ length: 6 }).map((_, index) => (
                        <li key={index} className="rounded-xl border border-subtle/60 bg-surface/50 p-3">
                            <div className="flex items-center justify-between gap-3">
                                <div className="h-4 w-36 max-w-[60%] rounded-full bg-container/70" />
                                <div className="h-5 w-24 rounded-full bg-container/70" />
                            </div>
                            <div className="mt-3 flex gap-3">
                                <div className="h-3 w-24 rounded-full bg-container/60" />
                                <div className="h-3 w-36 rounded-full bg-container/60" />
                            </div>
                        </li>
                    ))}
                </ul>
            </div>
        </div>
    );
}

interface AdminPanelSkeletonProps {
    section: string | null;
    memberCount?: number;
}

export function AdminPanelSkeleton({ section, memberCount = 6 }: AdminPanelSkeletonProps) {
    const fieldCount = section === "fixed-bills" ? 4 : section === "daily-meals" ? 1 : 3;
    return (
        <div className="space-y-4">
            <div className="clay-card flex animate-pulse flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
                <div>
                    <div className="h-5 w-48 rounded-full bg-container/70" />
                    <div className="mt-2 h-3 w-72 max-w-full rounded-full bg-container/60" />
                </div>
                <div className="h-10 w-48 rounded-full bg-kpi-sage" />
            </div>
            {section === "all-members" || section === "activity-log" ? (
                <LogCardSkeleton />
            ) : (
                <>
                    <header className="mb-5">
                        <div className="h-7 w-36 animate-pulse rounded-full bg-container/70" />
                        <div className="mt-2 h-4 w-72 max-w-full animate-pulse rounded-full bg-container/60" />
                    </header>
                    <div className="clay-card animate-pulse space-y-4 p-4 sm:p-6">
                        {section === "daily-meals" ? (
                            <>
                                <div className="h-11 w-full rounded-xl bg-container/60 sm:w-64" />
                                {Array.from({ length: memberCount }).map((_, index) => (
                                    <div key={index} className="grid grid-cols-[1fr_repeat(3,64px)] items-center gap-2 sm:grid-cols-[1fr_repeat(3,80px)]">
                                        <div className="h-4 w-28 rounded-full bg-container/70" />
                                        {Array.from({ length: 3 }).map((__, mealIndex) => (
                                            <div key={mealIndex} className="h-11 rounded-xl bg-container/60" />
                                        ))}
                                    </div>
                                ))}
                            </>
                        ) : (
                            <div className={`grid gap-3 ${fieldCount === 4 ? "sm:grid-cols-2" : ""}`}>
                                {Array.from({ length: fieldCount }).map((_, index) => (
                                    <div key={index}>
                                        <div className="mb-2 h-3 w-24 rounded-full bg-container/60" />
                                        <div className="h-11 w-full rounded-xl bg-container/60" />
                                    </div>
                                ))}
                                {section === "add-bazar" ? (
                                    <div className="col-span-full flex gap-2">
                                        {Array.from({ length: Math.min(memberCount, 6) }).map((_, index) => (
                                            <div key={index} className="h-8 w-20 rounded-full bg-kpi-sage" />
                                        ))}
                                    </div>
                                ) : null}
                            </div>
                        )}
                        <div className="h-11 w-40 rounded-full bg-brand/40" />
                    </div>
                </>
            )}
        </div>
    );
}

interface MealSheetSkeletonProps {
    rowCount?: number;
    memberCount?: number;
}

export function MealSheetSkeleton({ rowCount = 31, memberCount = 6 }: MealSheetSkeletonProps) {
    return (
        <div className="space-y-4">
            <header className="mb-5 animate-pulse">
                <div className="h-7 w-44 rounded-full bg-container/70" />
                <div className="mt-2 h-4 w-72 max-w-full rounded-full bg-container/60" />
            </header>
            <div className="clay-card animate-pulse overflow-hidden">
                <div className="flex items-center gap-2 border-b border-warning-border bg-warning-surface px-4 py-3 sm:px-6">
                    <div className="h-4 w-4 shrink-0 rounded-full bg-container/70" />
                    <div className="h-4 w-64 max-w-full rounded-full bg-container/70" />
                </div>
                <div className="hidden max-h-[70vh] overflow-auto overscroll-contain rounded-b-2xl lg:block">
                    <table className="w-full min-w-max table-fixed border-separate border-spacing-0 text-sm">
                    <thead>
                        <tr className="border-b border-subtle/60 text-left text-xs uppercase tracking-wide text-muted dark:border-subtle/60 dark:text-muted">
                            <th className="sticky left-0 top-0 z-30 h-12 w-28 bg-elevated/80 px-4 py-0 backdrop-blur sm:px-6">
                                <div className="h-4 w-24 rounded-full bg-container/70" />
                            </th>
                            {Array.from({ length: memberCount }).map((_, index) => (
                                <th key={index} colSpan={3} className="h-12 min-w-[10.5rem] px-2 py-0 text-center font-medium">
                                    <div className="mx-auto h-4 w-16 rounded-full bg-container/70" />
                                </th>
                            ))}
                        </tr>
                        <tr className="border-b border-subtle/60 text-left text-[10px] uppercase text-muted dark:border-subtle/60">
                            <th className="sticky left-0 top-12 z-30 h-10 w-28 bg-elevated px-4 py-0 backdrop-blur sm:px-6" />
                            {Array.from({ length: memberCount * 3 }).map((_, index) => (
                                <th key={index} className="h-10 w-14 px-1 py-0 text-center font-normal">
                                    <div className="mx-auto h-3 w-8 rounded-full bg-container/70" />
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {Array.from({ length: rowCount }).map((_, rowIndex) => (
                            <tr key={rowIndex} className="border-b border-subtle last:border-0 dark:border-subtle">
                                <td className="sticky left-0 whitespace-nowrap bg-surface/80 px-4 py-3 backdrop-blur dark:bg-surface/80 sm:px-6">
                                    <div className="h-4 w-20 rounded-full bg-container/70" />
                                    <div className="mt-2 h-3 w-16 rounded-full bg-container/70" />
                                </td>
                                {Array.from({ length: memberCount * 3 }).map((_, cellIndex) => (
                                    <td key={cellIndex} className="w-14 px-1 py-2.5 text-center">
                                        <div className="mx-auto h-10 min-w-10 rounded-full bg-container/70" />
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                    </table>
                </div>
                <div className="space-y-4 p-4 lg:hidden">
                    {Array.from({ length: rowCount }).map((_, rowIndex) => (
                        <div key={rowIndex} className="rounded-xl border border-subtle/60 bg-surface/50 p-4">
                            <div className="mb-3 h-5 w-32 rounded-full bg-container/70" />
                            <div className="space-y-3">
                                {Array.from({ length: memberCount }).map((__, memberIndex) => (
                                    <div key={memberIndex} className="flex items-center justify-between gap-3">
                                        <div className="h-4 w-24 rounded-full bg-container/70" />
                                        <div className="flex gap-2">
                                            {Array.from({ length: 3 }).map((___, mealIndex) => (
                                                <div key={mealIndex} className="h-10 w-10 rounded-full bg-container/70" />
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

interface SummaryTableSkeletonProps {
    count?: number;
}

export function SummaryTableSkeleton({ count = 6 }: SummaryTableSkeletonProps) {
    return (
        <div className="summary-responsive-container summary-report-sheet clay-card w-full animate-pulse overflow-hidden p-4 sm:p-8">
            <header className="summary-report-heading mb-5 flex items-center justify-between gap-4 border-b border-subtle/60 py-3">
                <div className="min-w-0">
                    <div className="h-7 w-40 rounded-full bg-container/70" />
                    <div className="mt-2 h-4 w-72 max-w-full rounded-full bg-container/60" />
                </div>
                <div className="h-10 w-36 shrink-0 rounded-full bg-container/70" />
            </header>
            <div className="summary-print-table summary-desktop-table overflow-x-auto overflow-y-hidden">
                <table className="w-full border-collapse text-left text-sm">
                    <thead>
                        <tr className="border-b border-subtle/60 bg-elevated/80">
                            {Array.from({ length: 5 }).map((_, index) => (
                                <th key={index} className="px-6 py-4">
                                    <div className="h-4 w-20 rounded-full bg-container/70" />
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {Array.from({ length: count }).map((_, index) => (
                            <tr key={index} className="border-b border-subtle/80">
                                {Array.from({ length: 5 }).map((__, cellIndex) => (
                                    <td key={cellIndex} className="px-6 py-4">
                                        <div className={`h-5 rounded-full bg-container/60 ${cellIndex === 0 ? "w-32" : "w-24"}`} />
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            <div className="summary-mobile-cards space-y-2 pt-4">
                {Array.from({ length: count }).map((_, index) => (
                    <div key={index} className="summary-mobile-member rounded-xl border border-subtle/60 bg-surface/50 p-3">
                        <div className="flex min-h-[72px] items-center justify-between gap-3">
                            <div className="min-w-0 flex-1">
                                <div className="h-5 w-32 max-w-full rounded-full bg-container/70" />
                                <div className="mt-2 h-3 w-28 rounded-full bg-container/60" />
                            </div>
                            <div className="h-7 w-32 max-w-[40%] rounded-full bg-kpi-sage" />
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}
