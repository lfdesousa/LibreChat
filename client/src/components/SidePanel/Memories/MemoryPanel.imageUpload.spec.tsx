/**
 * IR-1 console upload control: where the control sits.
 *
 * The Memories panel offers "Upload images" only when the fork API says the control is available
 * (sovereign backend). Under the default backend the panel shows nothing new (upstream parity).
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import MemoryPanel from './MemoryPanel';

/** ADDENDUM-1 B2: the dialog is a stand-in here, so the test sees whether it is mounted at all. */
let mockDialogMounts = 0;
let mockDialogUnmounts = 0;
let mockCloseDialog: () => void = () => undefined;
jest.mock('./ImageUpload', () => {
  const React = jest.requireActual('react');
  return {
    ImageUploadDialog: ({ onOpenChange }: { onOpenChange: (open: boolean) => void }) => {
      mockCloseDialog = () => onOpenChange(false);
      React.useEffect(() => {
        mockDialogMounts += 1;
        return () => {
          mockDialogUnmounts += 1;
        };
      }, []);
      return React.createElement('div', { 'data-testid': 'image-upload-dialog-stand-in' });
    },
  };
});

let mockCreateAccess = true;
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { id: 'user-1', role: 'USER' } }),
  useHasAccess: ({ permission }: { permission: string }) =>
    permission !== 'CREATE' || mockCreateAccess,
  useClockFormat: () => true,
}));
jest.mock('~/data-provider', () => ({
  useMemoriesQuery: () => ({
    data: { memories: [], totalTokens: 0, tokenLimit: null, usagePercentage: null },
    isLoading: false,
  }),
  useGetUserQuery: () => ({ data: { personalization: { memories: true } } }),
  useUpdateMemoryPreferencesMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useCreateMemoryMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useUpdateMemoryMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDeleteMemoryMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));

let mockCapability: unknown = undefined;
const mockCapabilityQuery = jest.fn(() => ({ data: mockCapability }));
/** Relative: `~/data-provider/ImageLibrary` is this file. Not `virtual` (see the dialog's spec). */
jest.mock('../../../data-provider/ImageLibrary', () => ({
  useImageUploadCapabilityQuery: () => mockCapabilityQuery(),
  uploadImage: jest.fn(),
  fetchImageStatus: jest.fn(),
}));

describe('MemoryPanel: the image upload control', () => {
  afterEach(() => {
    mockCapability = undefined;
    mockCreateAccess = true;
    mockCapabilityQuery.mockClear();
  });

  it('offers "Upload images" when the capability says upload: true, even with no memory yet', () => {
    mockCapability = { upload: true };
    render(<MemoryPanel />);
    expect(mockCapabilityQuery).toHaveBeenCalled();
    expect(screen.getByTestId('image-upload-open')).toBeInTheDocument();
    expect(screen.getByTestId('image-upload-open')).toHaveAccessibleName('com_image_upload_open');
  });

  it.each([{ upload: false }, undefined, {}, { upload: 'yes' }])(
    'offers nothing for capability %j (fail closed, upstream parity)',
    (capability) => {
      mockCapability = capability;
      render(<MemoryPanel />);
      expect(mockCapabilityQuery).toHaveBeenCalled();
      expect(screen.queryByTestId('image-upload-open')).not.toBeInTheDocument();
    },
  );

  it('ADDENDUM-1 B2: closing the dialog UNMOUNTS it (that is what stops its watches and aborts its uploads)', () => {
    mockCapability = { upload: true };
    mockDialogMounts = 0;
    mockDialogUnmounts = 0;
    render(<MemoryPanel />);
    expect(screen.queryByTestId('image-upload-dialog-stand-in')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('image-upload-open'));
    expect(screen.getByTestId('image-upload-dialog-stand-in')).toBeInTheDocument();
    expect([mockDialogMounts, mockDialogUnmounts]).toEqual([1, 0]);
    act(() => mockCloseDialog());
    expect(screen.queryByTestId('image-upload-dialog-stand-in')).not.toBeInTheDocument();
    expect([mockDialogMounts, mockDialogUnmounts]).toEqual([1, 1]);
  });

  it('offers nothing to a user without the create permission on memories', () => {
    mockCapability = { upload: true };
    mockCreateAccess = false;
    render(<MemoryPanel />);
    expect(mockCapabilityQuery).toHaveBeenCalled();
    expect(screen.queryByTestId('image-upload-open')).not.toBeInTheDocument();
  });
});
