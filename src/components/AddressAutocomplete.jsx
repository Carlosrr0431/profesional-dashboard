'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { formatMapPointLabel, looksLikeMapLink, placeQueryFromMapLink, readMapLinkPoint } from '../lib/mapLinkPoint';

const STYLES = `
@keyframes _ac_spin { to { transform: rotate(360deg); } }
@keyframes _ac_fade { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
`;

function hasUsableGeoPoint(lat, lng) {
  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) return false;
  if (Math.abs(parsedLat) < 0.0001 && Math.abs(parsedLng) < 0.0001) return false;
  return true;
}

function Spinner() {
  return (
    <div
      style={{
        width: 14,
        height: 14,
        border: '2px solid #E2E8F0',
        borderTopColor: '#DC2626',
        borderRadius: '50%',
        animation: '_ac_spin 0.65s linear infinite',
        flexShrink: 0,
      }}
    />
  );
}

function LocationIcon({ color = '#94A3B8' }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill={color}>
      <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5S10.62 6.5 12 6.5s2.5 1.12 2.5 2.5S13.38 11.5 12 11.5z" />
    </svg>
  );
}

function firstAddressLine(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.split(',')[0]?.trim() || '';
}

function buildSelectedAddressLabel({ title, line, fallback }) {
  const t = String(title || '').trim();
  const l = String(line || '').trim();
  const f = String(fallback || '').trim();
  if (t && l) {
    if (t.toLowerCase() === l.toLowerCase()) return t;
    return `${t}, ${l}`;
  }
  return t || l || f;
}

function filterSuggestionsByQuery(items, normalizedQuery) {
  const q = String(normalizedQuery || '').trim();
  if (!q) return [];
  const street = q.replace(/\b\d{1,5}[a-z]?\b/g, ' ').replace(/\s+/g, ' ').trim();
  const needle = street.length >= 3 ? street : q;
  return items.filter((item) => {
    const blob = `${item?.title || ''} ${item?.subtitle || ''} ${item?.address || ''}`.toLowerCase();
    return blob.includes(needle);
  });
}

export default function AddressAutocomplete({
  id,
  label,
  placeholder = 'Buscar dirección en Salta…',
  value,
  onChange,
  onSelect,
  disabled = false,
  required = false,
  inputIcon = null,
  endAction = null,
  emphasized = false,
  accentColor = '#DC2626',
  acceptMapLink = false,
  dense = false,
  onPendingPin = null,
}) {
  const [query, setQuery] = useState(value || '');
  const [suggestions, setSuggestions] = useState([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [focused, setFocused] = useState(false);
  const debounceRef = useRef(null);
  const wrapRef = useRef(null);
  const inputRef = useRef(null);
  const abortRef = useRef(null);
  const requestSeqRef = useRef(0);
  const suggestionsCacheRef = useRef(new Map());
  const sessionTokenRef = useRef(null);
  const pinFlightRef = useRef(new Map());
  const pickSeqRef = useRef(0);

  const beginSession = useCallback(() => {
    sessionTokenRef.current = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `sess-${Date.now()}`;
  }, []);

  useEffect(() => {
    setQuery(value || '');
  }, [value]);

  useEffect(() => {
    const onDocClick = (e) => {
      if (!wrapRef.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (abortRef.current) abortRef.current.abort();
  }, []);

  const ensurePin = useCallback((item) => {
    if (hasUsableGeoPoint(item?.lat, item?.lng)) return Promise.resolve(item);
    const label = String(item?.title || item?.address || '').trim();
    if (!label) return Promise.resolve(item);
    const key = `${item?.placeId || ''}|${label.toLowerCase()}`;
    const existing = pinFlightRef.current.get(key);
    if (existing) return existing;
    const job = (async () => {
      const qs = new URLSearchParams({ address: label });
      const res = await fetch(`/api/geo/geocode?${qs.toString()}`);
      const payload = await res.json().catch(() => null);
      if (!payload?.ok || !hasUsableGeoPoint(payload.data?.lat, payload.data?.lng)) return item;
      return {
        ...item,
        lat: payload.data.lat,
        lng: payload.data.lng,
        placeId: payload.data.placeId || item.placeId,
        title: payload.data.title || item.title,
        subtitle: payload.data.subtitle || item.subtitle,
        address: payload.data.formattedAddress || item.address,
        geocodeSource: payload.data.geocodeSource || null,
      };
    })().catch(() => item);
    pinFlightRef.current.set(key, job);
    return job;
  }, []);

  const fetchSuggestions = useCallback(async (text) => {
    const q = String(text || '').trim();
    if (q.length < 2) { setSuggestions([]); setOpen(false); return; }

    const normalized = q.toLowerCase().replace(/\s+/g, ' ').trim();
    const cached = suggestionsCacheRef.current.get(normalized);
    if (cached) {
      setSuggestions(cached);
      setOpen(cached.length > 0);
      setLoading(false);
      return;
    }

    // Reutiliza cache de prefijos para mostrar algo instantáneo mientras llega red.
    const prefixEntries = Array.from(suggestionsCacheRef.current.entries())
      .filter(([key]) => normalized.startsWith(key))
      .sort((a, b) => b[0].length - a[0].length);
    if (prefixEntries.length > 0) {
      const optimistic = filterSuggestionsByQuery(prefixEntries[0][1], normalized);
      if (optimistic.length > 0) {
        setSuggestions(optimistic.slice(0, 6));
        setOpen(true);
      }
    }

    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestSeqRef.current;

    setLoading(true);
    try {
      if (!sessionTokenRef.current) beginSession();
      const qs = new URLSearchParams({
        q,
        limit: '6',
        sessionToken: sessionTokenRef.current,
      });
      const res = await fetch(`/api/geo/autocomplete?${qs.toString()}`, {
        signal: controller.signal,
      });
      const payload = await res.json();
      if (requestId !== requestSeqRef.current) return;
      const nextSuggestions = payload?.ok ? payload.data : [];
      setSuggestions(nextSuggestions);
      suggestionsCacheRef.current.set(normalized, nextSuggestions);
      nextSuggestions.forEach((item) => {
        if (hasUsableGeoPoint(item?.lat, item?.lng)) return;
        if (!String(item?.placeId || '').startsWith('street:')) return;
        ensurePin(item).then((pinned) => {
          if (requestId !== requestSeqRef.current) return;
          if (!hasUsableGeoPoint(pinned?.lat, pinned?.lng)) return;
          setSuggestions((prev) => prev.map((row) => (
            row.placeId === item.placeId && row.title === item.title ? { ...row, ...pinned } : row
          )));
          const stored = suggestionsCacheRef.current.get(normalized);
          if (stored) {
            suggestionsCacheRef.current.set(normalized, stored.map((row) => (
              row.placeId === item.placeId && row.title === item.title ? { ...row, ...pinned } : row
            )));
          }
        });
      });
      if (suggestionsCacheRef.current.size > 80) {
        const firstKey = suggestionsCacheRef.current.keys().next().value;
        if (firstKey) suggestionsCacheRef.current.delete(firstKey);
      }
      setOpen(true);
    } catch {
      if (controller.signal.aborted) return;
      setSuggestions([]);
      setOpen(false);
    } finally {
      if (requestId === requestSeqRef.current) setLoading(false);
    }
  }, [beginSession, ensurePin]);

  const applyMapLink = useCallback(async (text) => {
    const point = readMapLinkPoint(text);
    if (!point) return false;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (abortRef.current) abortRef.current.abort();
    const requestId = ++requestSeqRef.current;
    const coordsLabel = formatMapPointLabel(point.lat, point.lng);
    const emit = (label) => {
      setQuery(label);
      onChange?.(label);
      onSelect?.({
        formattedAddress: label,
        lat: point.lat,
        lng: point.lng,
        placeId: null,
        title: label,
        subtitle: null,
        geocodeSource: 'map_url',
      });
    };
    emit(coordsLabel);
    setSuggestions([]);
    setOpen(false);
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        lat: String(point.lat),
        lng: String(point.lng),
        cacheOnly: '1',
      });
      const res = await fetch(`/api/geo/reverse?${qs.toString()}`);
      const payload = await res.json().catch(() => null);
      if (requestId !== requestSeqRef.current) return true;
      const name = String(payload?.data?.formattedAddress || '').trim();
      if (name) emit(name);
    } catch {
      // Si el cache no responde, queda la latitud y longitud del enlace.
    } finally {
      if (requestId === requestSeqRef.current) setLoading(false);
    }
    return true;
  }, [onChange, onSelect]);

  const handleInput = (e) => {
    pickSeqRef.current += 1;
    const text = e.target.value;
    if (acceptMapLink && looksLikeMapLink(text)) {
      if (readMapLinkPoint(text)) {
        void applyMapLink(text);
        return;
      }
      const place = placeQueryFromMapLink(text);
      if (place) {
        setQuery(place);
        onChange?.(place);
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => fetchSuggestions(place), 80);
        return;
      }
    }
    setQuery(text);
    onChange?.(text);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => fetchSuggestions(text), 80);
  };

  const resolvePick = async (item) => {
    const seq = ++pickSeqRef.current;
    const baseTitle = item.title || String(item.address || '').split(',')[0];
    const baseLine = firstAddressLine(item.subtitle || item.address);
    const labelText = buildSelectedAddressLabel({
      title: baseTitle,
      line: baseLine,
      fallback: item.address || '',
    });
    setQuery(labelText);
    onChange?.(labelText);
    setOpen(false);
    setSuggestions([]);

    const placeKey = String(item.placeId || '');
    let chosen = item;
    if (!hasUsableGeoPoint(item.lat, item.lng)) {
      setLoading(true);
      try {
        if (placeKey.startsWith('google:')) {
          const token = item.sessionToken || sessionTokenRef.current;
          const qs = new URLSearchParams();
          qs.set('placeId', placeKey);
          qs.set('formattedAddress', labelText);
          if (item.title) qs.set('title', item.title);
          if (item.subtitle) qs.set('subtitle', item.subtitle);
          if (token) qs.set('sessionToken', token);
          const res = await fetch(`/api/geo/geocode?${qs.toString()}`);
          const payload = await res.json();
          if (payload?.ok && hasUsableGeoPoint(payload.data?.lat, payload.data?.lng)) {
            chosen = {
              ...item,
              lat: payload.data.lat,
              lng: payload.data.lng,
              placeId: payload.data.placeId || item.placeId,
              title: payload.data.title || item.title,
              subtitle: payload.data.subtitle || item.subtitle,
              geocodeSource: payload.data.geocodeSource || null,
            };
          }
        } else {
          chosen = await ensurePin(item);
        }
      } catch {
        chosen = item;
      } finally {
        if (seq === pickSeqRef.current) setLoading(false);
      }
    }

    if (seq !== pickSeqRef.current) return;
    sessionTokenRef.current = null;
    if (!hasUsableGeoPoint(chosen.lat, chosen.lng)) return;
    onSelect?.({
      formattedAddress: labelText,
      lat: chosen.lat,
      lng: chosen.lng,
      placeId: chosen.placeId || null,
      title: chosen.title || null,
      subtitle: chosen.subtitle || null,
      geocodeSource: chosen.geocodeSource || null,
    });
  };

  const handlePick = (item) => {
    const job = resolvePick(item).catch(() => null);
    onPendingPin?.(job);
    return job;
  };

  const lit = focused || emphasized;
  const borderColor = lit ? accentColor : '#94A3B8';
  const shadowColor = lit ? `${accentColor}22` : 'transparent';

  return (
    <div ref={wrapRef} style={{ position: 'relative', zIndex: open ? 80 : 'auto' }}>
      <style>{STYLES}</style>

      {label && (
        <label
          htmlFor={id}
          style={{ display: 'block', fontSize: 11, color: '#64748B', marginBottom: 5, fontWeight: 700, letterSpacing: '0.05em' }}
        >
          {label}{required ? ' *' : ''}
        </label>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: `0 ${endAction ? 5 : 12}px 0 ${inputIcon ? 10 : 12}px`,
          background: disabled ? '#F8FAFC' : '#FFFFFF',
          border: `1.5px solid ${borderColor}`,
          borderRadius: 10,
          boxShadow: `0 0 0 3px ${shadowColor}`,
          transition: 'border-color 0.15s, box-shadow 0.15s',
        }}
      >
        {inputIcon ? (
          <span style={{ pointerEvents: 'none', display: 'flex', alignItems: 'center', flexShrink: 0 }}>
            {inputIcon}
          </span>
        ) : null}

        <input
          ref={inputRef}
          id={id}
          type="text"
          value={query}
          onChange={handleInput}
          onFocus={() => { beginSession(); setFocused(true); if (suggestions.length > 0) setOpen(true); }}
          onBlur={() => setFocused(false)}
          placeholder={placeholder}
          disabled={disabled}
          autoComplete="off"
          style={{
            flex: 1,
            minWidth: 0,
            padding: dense ? '9px 0' : '10px 0',
            background: 'transparent',
            border: 'none',
            color: '#0F172A',
            fontSize: 13,
            outline: 'none',
            fontFamily: 'inherit',
            cursor: disabled ? 'not-allowed' : 'text',
          }}
        />

        {loading ? (
          <span style={{ display: 'flex', flexShrink: 0 }}>
            <Spinner />
          </span>
        ) : null}

        {endAction ? (
          <span style={{ display: 'flex', flexShrink: 0 }}>
            {endAction}
          </span>
        ) : null}
      </div>

      {/* Dropdown */}
      {open && suggestions.length > 0 && (
        <div
          style={{
            position: 'absolute',
            left: 0, right: 0,
            top: 'calc(100% + 6px)',
            zIndex: 200,
            background: '#FFFFFF',
            border: '1px solid #E2E8F0',
            borderRadius: 12,
            boxShadow: '0 12px 32px rgba(0,0,0,0.14)',
            overflow: 'hidden',
            maxHeight: 260,
            overflowY: 'auto',
            animation: '_ac_fade 0.12s ease',
          }}
        >
          {suggestions.map((item, index) => (
            <SuggestionItem
              key={item.placeId || `${item.address}-${index}`}
              item={item}
              onPick={handlePick}
              isLast={index === suggestions.length - 1}
              accentColor={accentColor}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SuggestionItem({ item, onPick, isLast, accentColor }) {
  const [hovered, setHovered] = useState(false);
  const title = item.title || String(item.address || '').split(',')[0];
  const subtitle = item.subtitle || String(item.address || '').split(',').slice(1).join(',').trim();

  return (
    <button
      type="button"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={() => onPick(item)}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        width: '100%',
        textAlign: 'left',
        padding: '9px 14px',
        background: hovered ? '#F8FAFC' : '#FFFFFF',
        border: 'none',
        borderBottom: isLast ? 'none' : '1px solid #F1F5F9',
        cursor: 'pointer',
        transition: 'background 0.1s',
      }}
    >
      <span style={{ marginTop: 2, flexShrink: 0 }}>
        <LocationIcon color={hovered ? accentColor : '#94A3B8'} />
      </span>
      <div style={{ minWidth: 0 }}>
        <div style={{
          fontSize: 13,
          fontWeight: 600,
          color: '#0F172A',
          lineHeight: 1.35,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}>
          {title}
        </div>
        {subtitle && (
          <div style={{
            fontSize: 11,
            color: '#94A3B8',
            marginTop: 1,
            lineHeight: 1.3,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}>
            {subtitle}
          </div>
        )}
      </div>
    </button>
  );
}
