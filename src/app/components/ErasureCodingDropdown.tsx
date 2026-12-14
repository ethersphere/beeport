import React from 'react';
import CustomDropdown, { DropdownOption } from './CustomDropdown';

interface ErasureCodingDropdownProps {
  selectedLevel: number;
  onLevelChange: (level: number) => void;
  disabled?: boolean;
  className?: string;
}

const erasureCodingOptions: DropdownOption[] = [
  {
    value: 0,
    label: 'None (Default)',
    icon: '🔓',
    description: 'No extra protection · no extra storage',
  },
  {
    value: 1,
    label: 'Medium',
    icon: '🛡️',
    description: 'Survives about 1% data loss · about 8% more storage',
  },
  {
    value: 2,
    label: 'Strong',
    icon: '🔒',
    description: 'Survives about 5% data loss · about 20% more storage',
  },
  {
    value: 3,
    label: 'Insane',
    icon: '🔐',
    description: 'Survives about 10% data loss · about 32% more storage',
  },
  {
    value: 4,
    label: 'Paranoid',
    icon: '🏰',
    description: 'Survives about 50% data loss · about 230% more storage',
  },
];

const ErasureCodingDropdown: React.FC<ErasureCodingDropdownProps> = ({
  selectedLevel,
  onLevelChange,
  disabled = false,
  className = '',
}) => {
  const handleSelect = (value: string | number) => {
    onLevelChange(Number(value));
  };

  return (
    <CustomDropdown
      options={erasureCodingOptions}
      selectedValue={selectedLevel}
      onSelect={handleSelect}
      placeholder="Select erasure coding level..."
      disabled={disabled}
      className={className}
      showIcons={true}
    />
  );
};

export default ErasureCodingDropdown;
