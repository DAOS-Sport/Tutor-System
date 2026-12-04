import React, { useEffect, useMemo, useRef, useState } from 'react';
import { filterAndSortCoaches } from './constants';

export default function CoachCombobox({ coachOptions, value, onSelect }) {
  const [open, setOpen] = useState(false);
  const [inputText, setInputText] = useState(value || '');
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapRef = useRef(null);

  useEffect(() => {
    setInputText(value || '');
  }, [value]);

  useEffect(() => {
    function handleOutside(e) {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
        setInputText(value || '');
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [value]);

  const filtered = useMemo(
    () => filterAndSortCoaches(coachOptions, open ? inputText : ''),
    [coachOptions, inputText, open]
  );

  const items = useMemo(
    () => [{ name: '', label: '全部教練', isAll: true }, ...filtered.map((c) => ({ name: c.name, label: `${c.name}（${c.remainingCount}）`, isAll: false }))],
    [filtered]
  );

  function choose(name) {
    setInputText(name);
    setOpen(false);
    onSelect(name);
  }

  function handleKeyDown(e) {
    if (e.key === 'Escape') {
      setOpen(false);
      setInputText(value || '');
      return;
    }
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      setOpen(true);
      setActiveIndex(0);
      e.preventDefault();
      return;
    }
    if (open && e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => Math.min(items.length - 1, prev + 1));
    } else if (open && e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => Math.max(0, prev - 1));
    } else if (open && e.key === 'Enter') {
      e.preventDefault();
      const target = items[activeIndex];
      if (target) choose(target.name);
    }
  }

  return (
    <div ref={wrapRef} className="relative w-full">
      <input
        type="text"
        role="combobox"
        aria-label="教練"
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder="輸入教練姓名搜尋"
        value={inputText}
        onFocus={() => {
          setOpen(true);
          setActiveIndex(0);
        }}
        onChange={(e) => {
          setInputText(e.target.value);
          setOpen(true);
          setActiveIndex(0);
          if (e.target.value === '' && value) {
            onSelect('');
          }
        }}
        onKeyDown={handleKeyDown}
        className="w-full rounded-lg border border-[#d6dde6] bg-white px-3 py-2 text-sm text-[#25344a] placeholder-[#94a3b8] focus:border-[#147d76] focus:outline-none focus:ring-2 focus:ring-[#147d76]/15"
      />
      {open && (
        <ul
          role="listbox"
          className="absolute left-0 right-0 z-30 mt-1 max-h-64 overflow-y-auto rounded-xl border border-[#d6dde6] bg-white py-1 shadow-lg"
        >
          {items.map((item, idx) => (
            <li key={item.isAll ? '__all__' : item.name} role="option" aria-selected={value === item.name}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(item.name);
                }}
                className={`flex w-full items-center justify-between px-3 py-2 text-left text-sm transition ${
                  idx === activeIndex
                    ? 'bg-[#edf7f5] font-medium text-[#193469]'
                    : value === item.name
                      ? 'bg-[#f4f6f9] font-semibold text-[#193469]'
                      : 'text-[#25344a] hover:bg-[#f4f6f9]'
                } ${item.isAll ? 'border-b border-[#e8ecf0] font-semibold' : ''}`}
              >
                <span>{item.label}</span>
              </button>
            </li>
          ))}
          {filtered.length === 0 && inputText.trim() !== '' && (
            <li className="px-3 py-3 text-xs text-[#738094]">
              找不到相關教練，請換個姓名或部分字詞。
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
