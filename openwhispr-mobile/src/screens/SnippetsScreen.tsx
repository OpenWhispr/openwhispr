import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SearchableHeader } from '@/components/ui/SearchableHeader';
import { SnippetsView } from '@/components/features/SnippetsView';
import { useSnippetsStore } from '@/store/useSnippetsStore';

/** My Style → Snippets: short spoken cues that expand into longer text. */
export default function SnippetsScreen() {
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const isLoaded = useSnippetsStore((s) => s.isLoaded);
  const load = useSnippetsStore((s) => s.load);
  const isEmpty = useSnippetsStore((s) => s.entries.length === 0);

  useEffect(() => {
    if (!isLoaded) load();
  }, [isLoaded, load]);

  return (
    <View className="flex-1 bg-systemBackground">
      <SearchableHeader
        title="Snippets"
        fallbackRoute="/(tabs)/(dictionary)"
        searching={searching}
        onSearchingChange={setSearching}
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder="Search snippets"
        canSearch={!isEmpty}
      />
      <SnippetsView query={query} />
    </View>
  );
}
