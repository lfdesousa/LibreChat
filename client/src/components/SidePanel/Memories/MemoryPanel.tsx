import { useMemo, useState, useEffect } from 'react';
import { matchSorter } from 'match-sorter';
import { Plus, ImagePlus } from 'lucide-react';
import { SystemRoles, PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  Button,
  Checkbox,
  Dropdown,
  FilterInput,
  TooltipAnchor,
  OGDialogTrigger,
  useToastContext,
} from '@librechat/client';
import type { TUserMemory } from 'librechat-data-provider';
import {
  MEMORY_LAYER_ALL,
  MEMORY_LAYER_FILTER_VALUES,
  getMemoryLayerLabelKey,
  hasSovereignLayerData,
} from '~/utils/memory';
import {
  useUpdateMemoryPreferencesMutation,
  useMemoriesQuery,
  useGetUserQuery,
} from '~/data-provider';
import { useImageUploadCapabilityQuery } from '~/data-provider/ImageLibrary';
import { useLocalize, useAuthContext, useHasAccess } from '~/hooks';
import { PanelFooter, PanelContent } from '~/components/ui';
import MemoryCardSkeleton from './MemoryCardSkeleton';
import MemoryCreateDialog from './MemoryCreateDialog';
import MemoryUsageBadge from './MemoryUsageBadge';
import { ImageUploadDialog } from './ImageUpload';
import AdminSettings from './AdminSettings';
import MemoryList from './MemoryList';
import { cn } from '~/utils';

/** Partition filter sentinels; any other value is an agent id */
const PARTITION_ALL = 'all';
const PARTITION_PERSONAL = 'personal';

export default function MemoryPanel() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { data: userData } = useGetUserQuery();
  const { data: memData, isLoading } = useMemoriesQuery();
  const { showToast } = useToastContext();
  const [searchQuery, setSearchQuery] = useState('');
  const [partitionFilter, setPartitionFilter] = useState(PARTITION_ALL);
  const [layerFilter, setLayerFilter] = useState<string>(MEMORY_LAYER_ALL);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [imageDialogOpen, setImageDialogOpen] = useState(false);
  const { data: imageCapability } = useImageUploadCapabilityQuery();
  /** IR-1: offered only when the fork API says so (sovereign backend); else nothing shows. */
  const canUploadImages = imageCapability?.upload === true;
  const [referenceSavedMemories, setReferenceSavedMemories] = useState(true);

  const updateMemoryPreferencesMutation = useUpdateMemoryPreferencesMutation({
    onSuccess: () => {
      showToast({
        message: localize('com_ui_preferences_updated'),
        status: 'success',
      });
    },
    onError: () => {
      showToast({
        message: localize('com_ui_error_updating_preferences'),
        status: 'error',
      });
      setReferenceSavedMemories((prev) => !prev);
    },
  });

  useEffect(() => {
    if (userData?.personalization?.memories !== undefined) {
      setReferenceSavedMemories(userData.personalization.memories);
    }
  }, [userData?.personalization?.memories]);

  const handleMemoryToggle = (checked: boolean) => {
    setReferenceSavedMemories(checked);
    updateMemoryPreferencesMutation.mutate({ memories: checked });
  };

  const hasReadAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.READ,
  });

  const hasUpdateAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.UPDATE,
  });

  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.CREATE,
  });

  const hasOptOutAccess = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.OPT_OUT,
  });

  const memories: TUserMemory[] = useMemo(() => memData?.memories ?? [], [memData]);

  const partitionOptions = useMemo(() => {
    const agentsById = new Map<string, string>();
    for (const memory of memories) {
      if (memory.agentId != null && !agentsById.has(memory.agentId)) {
        agentsById.set(memory.agentId, memory.agentName ?? memory.agentId);
      }
    }
    if (agentsById.size === 0) {
      return null;
    }
    return [
      { value: PARTITION_ALL, label: localize('com_ui_memories_all') },
      { value: PARTITION_PERSONAL, label: localize('com_ui_memories_personal') },
      ...[...agentsById.entries()].map(([value, label]) => ({ value, label })),
    ];
  }, [memories, localize]);

  /** Falls back to "all" when the selected partition no longer exists
   *  (e.g. the last memory of that agent was deleted), so the panel never
   *  gets stuck filtering on a removed partition. */
  const activePartition = useMemo(() => {
    if (partitionFilter === PARTITION_ALL || partitionFilter === PARTITION_PERSONAL) {
      return partitionFilter;
    }
    return partitionOptions?.some((option) => option.value === partitionFilter)
      ? partitionFilter
      : PARTITION_ALL;
  }, [partitionOptions, partitionFilter]);

  /** True only when the sovereign-memory adapter (M3-WU-D2-2) has projected a
   *  `layer` on at least one entry — the default `mongo` backend never does,
   *  so the filter chrome below stays entirely absent and the panel renders
   *  byte-equivalent to upstream (M3-WU-D2-3 Part A, requirement 6). */
  const hasLayerData = useMemo(() => hasSovereignLayerData(memories), [memories]);

  const layerOptions = useMemo(() => {
    if (!hasLayerData) {
      return null;
    }
    return [
      { value: MEMORY_LAYER_ALL, label: localize('com_ui_memories_layer_all') },
      ...MEMORY_LAYER_FILTER_VALUES.map((layer) => {
        const labelKey = getMemoryLayerLabelKey(layer);
        return { value: layer, label: labelKey ? localize(labelKey) : layer };
      }),
    ];
  }, [hasLayerData, localize]);

  /** Falls back to "all" once there is no layer data to filter by (e.g. the
   *  mongo backend, or a stale selection from a prior sovereign session). */
  const activeLayer = useMemo(() => {
    if (!hasLayerData) {
      return MEMORY_LAYER_ALL;
    }
    return layerFilter === MEMORY_LAYER_ALL ||
      (MEMORY_LAYER_FILTER_VALUES as readonly string[]).includes(layerFilter)
      ? layerFilter
      : MEMORY_LAYER_ALL;
  }, [hasLayerData, layerFilter]);

  const filteredMemories = useMemo(() => {
    const partitionMemories =
      activePartition === PARTITION_ALL
        ? memories
        : memories.filter((memory) =>
            activePartition === PARTITION_PERSONAL
              ? memory.agentId == null
              : memory.agentId === activePartition,
          );
    const layerMemories =
      activeLayer === MEMORY_LAYER_ALL
        ? partitionMemories
        : partitionMemories.filter((memory) => memory.layer === activeLayer);
    return matchSorter(layerMemories, searchQuery, {
      keys: ['key', 'value'],
    });
  }, [memories, searchQuery, activePartition, activeLayer]);

  if (!hasReadAccess) {
    return (
      <div className="flex h-full w-full items-center justify-center p-4">
        <div className="text-center">
          <p className="text-sm text-text-secondary">{localize('com_ui_no_read_access')}</p>
        </div>
      </div>
    );
  }

  const tokenLimit = memData?.tokenLimit ?? null;
  const showUsageBadge = tokenLimit != null;

  return (
    <div
      role="region"
      aria-label={localize('com_ui_memories')}
      className="flex h-full w-full flex-col overflow-hidden pt-2"
    >
      {/* Sticky header: filter, partition, usage + toggle */}
      <div className="shrink-0 space-y-2 px-3 pb-2">
        {/* Header: Filter + Create Button */}
        <div className="flex items-center gap-2">
          <FilterInput
            inputId="memory-search"
            label={localize('com_ui_memories_filter')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            containerClassName="flex-1"
          />
          {hasCreateAccess && (
            <MemoryCreateDialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
              <OGDialogTrigger asChild>
                <TooltipAnchor
                  description={localize('com_ui_create_memory')}
                  side="bottom"
                  render={
                    <Button
                      variant="outline"
                      size="icon"
                      className="size-9 shrink-0 bg-transparent"
                      aria-label={localize('com_ui_create_memory')}
                      onClick={() => setCreateDialogOpen(true)}
                    >
                      <Plus className="size-4" aria-hidden="true" />
                    </Button>
                  }
                />
              </OGDialogTrigger>
            </MemoryCreateDialog>
          )}
          {hasCreateAccess && canUploadImages && (
            <TooltipAnchor
              description={localize('com_image_upload_open')}
              side="bottom"
              render={
                <Button
                  variant="outline"
                  size="icon"
                  className="size-9 shrink-0 bg-transparent"
                  aria-label={localize('com_image_upload_open')}
                  data-testid="image-upload-open"
                  onClick={() => setImageDialogOpen(true)}
                >
                  <ImagePlus className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          )}
          {imageDialogOpen && (
            <ImageUploadDialog open={imageDialogOpen} onOpenChange={setImageDialogOpen} />
          )}
        </div>

        {/* Partition filter (only when agent-scoped memories exist) */}
        {partitionOptions && (
          <Dropdown
            value={activePartition}
            onChange={setPartitionFilter}
            options={partitionOptions}
            className="w-full"
            triggerClassName="w-full"
            ariaLabel={localize('com_ui_memories_partition_filter')}
            testId="memory-partition-filter"
          />
        )}

        {/* Layer filter (sovereign backend only — absent under the default mongo backend) */}
        {layerOptions && (
          <Dropdown
            value={activeLayer}
            onChange={setLayerFilter}
            options={layerOptions}
            className="w-full"
            triggerClassName="w-full"
            ariaLabel={localize('com_ui_memories_layer_filter')}
            testId="memory-layer-filter"
          />
        )}

        {/* Controls: Usage Badge + Memory Toggle */}
        {(showUsageBadge || hasOptOutAccess) && (
          <div className="flex items-center justify-between">
            {/* Usage Badge */}
            {showUsageBadge && (
              <MemoryUsageBadge
                percentage={memData?.usagePercentage ?? 0}
                tokenLimit={tokenLimit}
                totalTokens={memData?.totalTokens ?? 0}
              />
            )}

            {/* Memory Toggle */}
            {hasOptOutAccess && (
              <Button
                size="sm"
                variant="outline"
                className={cn(
                  showUsageBadge ? 'ml-auto' : 'w-full',
                  referenceSavedMemories && 'bg-surface-hover hover:bg-surface-hover',
                )}
                onClick={() => handleMemoryToggle(!referenceSavedMemories)}
                aria-label={localize('com_ui_use_memory')}
                aria-pressed={referenceSavedMemories}
                disabled={updateMemoryPreferencesMutation.isLoading}
              >
                <Checkbox
                  checked={referenceSavedMemories}
                  tabIndex={-1}
                  aria-hidden="true"
                  aria-label={localize('com_ui_use_memory')}
                  className="pointer-events-none"
                />
                {localize('com_ui_use_memory')}
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Only the list scrolls */}
      <PanelContent isLoading={isLoading} skeleton={<MemoryCardSkeleton />} className="px-3 pb-3">
        <MemoryList
          memories={filteredMemories}
          hasUpdateAccess={hasUpdateAccess}
          isFiltered={searchQuery.length > 0}
        />
      </PanelContent>

      {user?.role === SystemRoles.ADMIN && (
        <PanelFooter>
          <AdminSettings />
        </PanelFooter>
      )}
    </div>
  );
}
