"use client";

import { Check, ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

export interface ThemedSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface ThemedSelectProps {
  value: string;
  options: ThemedSelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
  placeholder?: string;
}

export function ThemedSelect({
  value,
  options,
  onChange,
  ariaLabel,
  className = "",
  disabled = false,
  placeholder = "Select an option",
}: ThemedSelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const activeOption = options[activeIndex];

  useEffect(() => {
    if (!isOpen) return;

    function handlePointerDown(event: PointerEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setIsOpen(false);
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    listboxRef.current?.focus();
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [isOpen]);

  function getFirstEnabledIndex(startIndex: number, direction: 1 | -1) {
    for (let offset = 0; offset < options.length; offset += 1) {
      const index = (startIndex + direction * offset + options.length) % options.length;
      if (!options[index].disabled) return index;
    }
    return -1;
  }

  function openSelect() {
    const initialIndex = selectedOption && !selectedOption.disabled
      ? selectedIndex
      : getFirstEnabledIndex(0, 1);
    setActiveIndex(Math.max(initialIndex, 0));
    setIsOpen(true);
  }

  function selectOption(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setIsOpen(false);
    triggerRef.current?.focus();
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openSelect();
    }
  }

  function handleListboxKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "Tab") {
      setIsOpen(false);
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = getFirstEnabledIndex(activeIndex + direction, direction);
      if (nextIndex >= 0) setActiveIndex(nextIndex);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const startIndex = event.key === "Home" ? 0 : options.length - 1;
      const direction = event.key === "Home" ? 1 : -1;
      const nextIndex = getFirstEnabledIndex(startIndex, direction);
      if (nextIndex >= 0) setActiveIndex(nextIndex);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectOption(activeIndex);
    }
  }

  return (
    <div ref={rootRef} className={`relative w-full ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={listboxId}
        onClick={() => (isOpen ? setIsOpen(false) : openSelect())}
        onKeyDown={handleTriggerKeyDown}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-2xl border border-subtle bg-elevated/60 px-3 py-2.5 text-left text-sm text-primary outline-none transition focus:border-brand focus:ring-2 focus:ring-brand/30 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span className={selectedOption ? "truncate" : "truncate text-muted"}>
          {selectedOption?.label ?? placeholder}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={`h-4 w-4 shrink-0 text-muted transition-transform duration-150 ${isOpen ? "rotate-180" : ""}`}
        />
      </button>
      <div
        ref={listboxRef}
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel}
        aria-hidden={!isOpen}
        aria-activedescendant={isOpen && activeOption ? `${listboxId}-option-${activeIndex}` : undefined}
        tabIndex={isOpen ? 0 : -1}
        onKeyDown={handleListboxKeyDown}
        className={`absolute left-0 right-0 top-full z-50 mt-2 max-h-60 overflow-y-auto rounded-2xl border border-subtle bg-surface p-1.5 shadow-xl transition duration-150 ${
          isOpen
            ? "visible translate-y-0 opacity-100"
            : "invisible -translate-y-1 opacity-0 pointer-events-none"
        }`}
      >
        {options.map((option, index) => (
          <div
            key={option.value}
            id={`${listboxId}-option-${index}`}
            role="option"
            aria-selected={option.value === value}
            aria-disabled={option.disabled || undefined}
            onMouseMove={() => {
              if (!option.disabled) setActiveIndex(index);
            }}
            onClick={() => selectOption(index)}
            className={`flex min-h-10 cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-sm transition-colors ${
              option.disabled
                ? "cursor-not-allowed text-muted opacity-60"
                : index === activeIndex
                  ? "bg-kpi-sage text-brand-secondary"
                  : "text-primary hover:bg-elevated"
            }`}
          >
            <span className="truncate">{option.label}</span>
            {option.value === value ? (
              <Check className="h-4 w-4 shrink-0 text-brand-secondary" aria-hidden="true" />
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
