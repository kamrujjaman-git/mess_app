"use client";

import { motion, useReducedMotion, type PanInfo } from "framer-motion";
import { Pencil, Trash2 } from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";

interface SwipeableListItemProps {
    children: ReactNode;
    onEdit?: () => void;
    onDelete?: () => void;
    isExpanded?: boolean;
    editLabel?: string;
    deleteLabel?: string;
    className?: string;
    style?: CSSProperties;
}

const OPEN_OFFSET = 80;

export function SwipeableListItem({
    children,
    onEdit,
    onDelete,
    isExpanded = false,
    editLabel = "Edit",
    deleteLabel = "Delete",
    className = "",
    style,
}: SwipeableListItemProps) {
    const reduceMotion = useReducedMotion();
    const [openSide, setOpenSide] = useState<"left" | "right" | null>(null);
    const [swipeOffset, setSwipeOffset] = useState(0);

    function handleDrag(_: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) {
        if (!isExpanded) setSwipeOffset(info.offset.x);
    }

    function handleDragEnd(_: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) {
        if (isExpanded) {
            setOpenSide(null);
            setSwipeOffset(0);
            return;
        }

        const offsetX = info.offset.x;

        if (info.velocity.x < -200 && onDelete) {
            setOpenSide("right");
            setSwipeOffset(-OPEN_OFFSET);
            return;
        }

        if (info.velocity.x > 200 && onEdit) {
            setOpenSide("left");
            setSwipeOffset(OPEN_OFFSET);
            return;
        }

        if (offsetX < -40 && onDelete) {
            setOpenSide("right");
            setSwipeOffset(-OPEN_OFFSET);
            return;
        }

        if (offsetX > 40 && onEdit) {
            setOpenSide("left");
            setSwipeOffset(OPEN_OFFSET);
            return;
        }

        setOpenSide(null);
        setSwipeOffset(0);
    }

    function handleCardClick() {
        setOpenSide(null);
        setSwipeOffset(0);
    }

    function handleAction(action: "edit" | "delete") {
        setOpenSide(null);
        setSwipeOffset(0);
        if (action === "edit") {
            onEdit?.();
        } else {
            onDelete?.();
        }
    }

    const showSwipeActions = !isExpanded && Math.abs(swipeOffset) > 4;

    return (
        <div
            className={`relative w-full touch-pan-y overflow-hidden rounded-2xl ${className}`}
            style={style}
        >
            {onEdit ? (
                <button
                    type="button"
                    onClick={() => handleAction("edit")}
                    aria-label={editLabel}
                    aria-hidden={!showSwipeActions}
                    disabled={!showSwipeActions}
                    tabIndex={showSwipeActions ? 0 : -1}
                    className={`absolute inset-y-0 left-0 z-0 flex w-20 items-center justify-center rounded-l-2xl bg-brand-fill text-brand-on-fill transition-[opacity,background-color] hover:bg-brand-fill-hover ${
                        showSwipeActions
                            ? "pointer-events-auto opacity-100"
                            : "pointer-events-none opacity-0"
                    }`}
                >
                    <Pencil className="h-5 w-5" aria-hidden="true" />
                </button>
            ) : null}
            {onDelete ? (
                <button
                    type="button"
                    onClick={() => handleAction("delete")}
                    aria-label={deleteLabel}
                    aria-hidden={!showSwipeActions}
                    disabled={!showSwipeActions}
                    tabIndex={showSwipeActions ? 0 : -1}
                    className={`absolute inset-y-0 right-0 z-0 flex w-20 items-center justify-center rounded-r-2xl bg-danger-fill text-danger-on-fill transition-[opacity,background-color] hover:bg-danger-fill-hover active:bg-danger-fill-hover ${
                        showSwipeActions
                            ? "pointer-events-auto opacity-100"
                            : "pointer-events-none opacity-0"
                    }`}
                >
                    <Trash2 className="h-5 w-5" aria-hidden="true" />
                </button>
            ) : null}

            <motion.div
                drag={isExpanded ? false : "x"}
                dragConstraints={{
                    left: onDelete ? -OPEN_OFFSET : 0,
                    right: onEdit ? OPEN_OFFSET : 0,
                }}
                dragElastic={0.1}
                dragMomentum={false}
                onDrag={handleDrag}
                onDragEnd={handleDragEnd}
                onClick={handleCardClick}
                animate={{
                    x: isExpanded
                        ? 0
                        : openSide === "left"
                            ? OPEN_OFFSET
                            : openSide === "right"
                                ? -OPEN_OFFSET
                                : 0,
                }}
                transition={reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 320, damping: 30 }}
                style={{
                    touchAction: "pan-y",
                }}
                className="relative z-10 h-full w-full cursor-pointer select-none rounded-2xl border border-subtle/80 bg-surface p-2.5 shadow-sm dark:border-subtle"
            >
                {children}
            </motion.div>
        </div>
    );
}
