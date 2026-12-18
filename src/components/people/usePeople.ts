import { useCallback, useEffect, useRef, useState } from "react";
import type { PersonDetail, PersonSummary } from "../../types/people";

export interface PeopleGroups {
  self: PersonSummary | null;
  known: PersonSummary[];
  noVoice: PersonSummary[];
}

export function matchesPeopleSearch(person: PersonSummary, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    person.name.toLowerCase().includes(needle) ||
    Boolean(person.email && person.email.toLowerCase().includes(needle))
  );
}

export function groupPeople(people: PersonSummary[], query = ""): PeopleGroups {
  const visible = people.filter((person) => matchesPeopleSearch(person, query));
  return {
    self: visible.find((person) => person.isSelf) ?? null,
    known: visible.filter((person) => !person.isSelf && person.state !== "none"),
    noVoice: visible.filter((person) => !person.isSelf && person.state === "none"),
  };
}

export function findSamePerson(people: PersonSummary[], previous: PersonSummary | null) {
  if (!previous) return null;
  return (
    people.find((person) => person.key === previous.key) ??
    (previous.profileId != null
      ? people.find((person) => person.profileId === previous.profileId)
      : undefined) ??
    (previous.email
      ? people.find((person) => person.email && person.email === previous.email)
      : undefined) ??
    (previous.isSelf ? people.find((person) => person.isSelf) : undefined) ??
    null
  );
}

export function usePeople() {
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<PersonDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const selectedRef = useRef<PersonSummary | null>(null);
  const loadIdRef = useRef(0);

  const loadDetail = useCallback(async (key: string | null) => {
    const id = ++loadIdRef.current;
    if (!key) {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    try {
      const result = await window.electronAPI?.peopleGet?.(key);
      if (id !== loadIdRef.current) return;
      setDetail(result?.success ? (result.person ?? null) : null);
    } catch {
      if (id === loadIdRef.current) setDetail(null);
    } finally {
      if (id === loadIdRef.current) setDetailLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const result = await window.electronAPI?.peopleList?.();
      const list = result?.success ? (result.people ?? []) : [];
      setPeople(list);
      const same = findSamePerson(list, selectedRef.current);
      const next = same ?? list[0] ?? null;
      selectedRef.current = next;
      setSelectedKey(next?.key ?? null);
      await loadDetail(next?.key ?? null);
    } finally {
      setLoading(false);
    }
  }, [loadDetail]);

  useEffect(() => {
    void refresh();
    const off = window.electronAPI?.onPeopleChanged?.(() => void refresh());
    return () => off?.();
  }, [refresh]);

  const select = useCallback(
    (key: string) => {
      const person = people.find((entry) => entry.key === key) ?? null;
      selectedRef.current = person;
      setSelectedKey(key);
      void loadDetail(key);
    },
    [people, loadDetail]
  );

  const followPerson = useCallback((profileId: number | null | undefined) => {
    if (profileId == null || !selectedRef.current) return;
    selectedRef.current = { ...selectedRef.current, profileId };
  }, []);

  return {
    people,
    loading,
    selectedKey,
    detail,
    detailLoading,
    select,
    refresh,
    followPerson,
  };
}
