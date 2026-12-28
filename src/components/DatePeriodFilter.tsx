import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Calendar, ChevronDown } from 'lucide-react';
import type { DatePreset } from '../types/qc';

export interface DatePeriodValue {
  datePreset: DatePreset;
  dateMonth?: number;
  dateFrom: string;
  dateTo: string;
}

interface DatePeriodFilterProps {
  label?: string;
  datePreset: DatePreset;
  dateMonth?: number;
  dateFrom: string;
  dateTo: string;
  onChange: (next: DatePeriodValue) => void;
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

function formatDateForDisplay(isoDate: string): string {
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
}

function parseDisplayDate(displayDate: string): string | null {
  if (!displayDate.trim()) return '';
  const match = displayDate.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const candidate = new Date(0);
  candidate.setUTCHours(0, 0, 0, 0);
  candidate.setUTCFullYear(year, month - 1, day);
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }

  const pad = (value: number) => String(value).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`;
}

function DateInput({
  value,
  label,
  onChange,
}: {
  value: string;
  label: string;
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = useState(() => formatDateForDisplay(value));
  const datePickerRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft(formatDateForDisplay(value));
  }, [value]);

  const openDatePicker = () => {
    const picker = datePickerRef.current as (HTMLInputElement & { showPicker?: () => void }) | null;
    if (!picker) return;
    if (picker.showPicker) picker.showPicker();
    else picker.click();
  };

  return (
    <div className="relative w-[122px] sm:w-[132px] shrink-0">
      <input
        type="text"
        inputMode="numeric"
        autoComplete="off"
        maxLength={10}
        value={draft}
        placeholder="dd/mm/yyyy"
        aria-label={label}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next);
          const parsed = parseDisplayDate(next);
          if (parsed !== null) onChange(parsed);
        }}
        onBlur={() => {
          const parsed = parseDisplayDate(draft);
          setDraft(formatDateForDisplay(parsed ?? value));
        }}
        className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1 pl-2 pr-8 text-xs tabular-nums text-slate-700 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none focus:ring-2 focus:ring-sky-500/20"
      />
      <button
        type="button"
        aria-label={`Chọn ${label.toLocaleLowerCase('vi-VN')}`}
        onClick={openDatePicker}
        className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-slate-600 hover:bg-slate-200"
      >
        <Calendar className="h-3.5 w-3.5" />
      </button>
      <input
        ref={datePickerRef}
        type="date"
        tabIndex={-1}
        aria-hidden="true"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="pointer-events-none absolute right-2 top-1 h-px w-px opacity-0"
      />
    </div>
  );
}

export function getCurrentMonthNumber(): number {
  return new Date().getMonth() + 1;
}

export function DatePeriodFilter({
  label = 'Kỳ báo cáo:',
  datePreset,
  dateMonth,
  dateFrom,
  dateTo,
  onChange,
}: DatePeriodFilterProps) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const activeMonth =
    typeof dateMonth === 'number' && dateMonth >= 1 && dateMonth <= 12
      ? Math.floor(dateMonth)
      : currentMonth;

  const [monthOpen, setMonthOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const computePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const popoverWidth = 264;
    const popoverHeight = 236;
    const pad = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = rect.left;
    if (left + popoverWidth > vw - pad) {
      left = Math.max(pad, rect.right - popoverWidth);
    }
    if (left < pad) left = pad;

    const spaceBelow = vh - rect.bottom;
    const top =
      spaceBelow >= popoverHeight + 8 || spaceBelow >= rect.top
        ? rect.bottom + 8
        : Math.max(pad, rect.top - popoverHeight - 8);

    return { top, left };
  }, []);

  useEffect(() => {
    if (!monthOpen) return;
    setPopoverPos(computePosition());

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (triggerRef.current?.contains(target) || popoverRef.current?.contains(target))
      ) {
        return;
      }
      setMonthOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMonthOpen(false);
    };
    const handleReposition = () => {
      setPopoverPos(computePosition());
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [monthOpen, computePosition]);

  const handleSelectSimple = (preset: 'today' | '7d') => {
    setMonthOpen(false);
    onChange({
      datePreset: preset,
      dateMonth: activeMonth,
      dateFrom,
      dateTo,
    });
  };

  const handleSelectCustom = () => {
    setMonthOpen(false);
    onChange({
      datePreset: 'custom',
      dateMonth: activeMonth,
      dateFrom,
      dateTo,
    });
  };

  const handleSelectMonth = (month: number) => {
    setMonthOpen(false);
    onChange({
      datePreset: 'month',
      dateMonth: month,
      dateFrom,
      dateTo,
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-500 mr-1">
        <Calendar className="w-3.5 h-3.5" />
        {label}
      </span>

      <button
        type="button"
        onClick={() => handleSelectSimple('today')}
        className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
          datePreset === 'today'
            ? 'bg-sky-600 text-white shadow-sm'
            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
        }`}
      >
        Hôm nay
      </button>

      <button
        type="button"
        onClick={() => handleSelectSimple('7d')}
        className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
          datePreset === '7d'
            ? 'bg-sky-600 text-white shadow-sm'
            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
        }`}
      >
        7 ngày
      </button>

      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={monthOpen}
        onClick={() => setMonthOpen((prev) => !prev)}
        className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
          datePreset === 'month'
            ? 'bg-sky-600 text-white shadow-sm'
            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
        }`}
      >
        <span>{datePreset === 'month' ? `Tháng ${activeMonth}` : 'Tháng'}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 transition-transform ${monthOpen ? 'rotate-180' : ''}`}
        />
      </button>

      <button
        type="button"
        onClick={handleSelectCustom}
        className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
          datePreset === 'custom'
            ? 'bg-sky-600 text-white shadow-sm'
            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
        }`}
      >
        Tùy chọn
      </button>

      {datePreset === 'custom' && (
        <div className="flex items-center gap-1.5 ml-1">
          <DateInput
            value={dateFrom}
            label="ngày bắt đầu"
            onChange={(date) =>
              onChange({
                datePreset: 'custom',
                dateMonth: activeMonth,
                dateFrom: date,
                dateTo,
              })
            }
          />
          <span className="text-slate-400 text-xs">→</span>
          <DateInput
            value={dateTo}
            label="ngày kết thúc"
            onChange={(date) =>
              onChange({
                datePreset: 'custom',
                dateMonth: activeMonth,
                dateFrom,
                dateTo: date,
              })
            }
          />
        </div>
      )}

      {monthOpen &&
        popoverPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`Chọn tháng trong năm ${currentYear}`}
            style={{
              position: 'fixed',
              top: popoverPos.top,
              left: popoverPos.left,
              width: 264,
              maxWidth: 'calc(100vw - 24px)',
              zIndex: 9999,
            }}
            className="rounded-2xl bg-white border border-slate-200 shadow-2xl p-3 space-y-2.5"
          >
            <div className="flex items-center justify-between px-1 pb-2 border-b border-slate-100">
              <span className="text-xs font-extrabold text-slate-800">
                Chọn tháng · Năm {currentYear}
              </span>
              <span className="text-[11px] font-semibold text-sky-600 bg-sky-50 px-2 py-0.5 rounded-md">
                12 tháng
              </span>
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              {MONTHS.map((m) => {
                const isSelected = datePreset === 'month' && activeMonth === m;
                const isCurrent = m === currentMonth;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => handleSelectMonth(m)}
                    className={`relative px-2 py-2 rounded-xl text-xs font-semibold transition cursor-pointer border ${
                      isSelected
                        ? 'bg-sky-600 text-white border-sky-600 shadow-sm'
                        : isCurrent
                          ? 'bg-sky-50/80 text-sky-700 border-sky-300 hover:bg-sky-100'
                          : 'bg-slate-50 text-slate-700 border-slate-200/80 hover:bg-slate-100 hover:border-slate-300'
                    }`}
                  >
                    Tháng {m}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
