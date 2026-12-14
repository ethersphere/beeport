import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import styles from './css/CustomDropdown.module.css';

export interface DropdownOption {
  value: string | number;
  label: string;
  icon?: string;
  description?: string;
}

/** Gap between the button and the list (matches the CSS margin). */
const MENU_GAP_PX = 4;
/** Room kept free between the list and the window edge. */
const VIEWPORT_MARGIN_PX = 12;
/** Height of the search box above the options, when it shows. */
const SEARCH_BOX_PX = 56;
/** The list never gets shorter than this; the page scrolls for the rest. */
const MIN_LIST_PX = 120;
/** The list never gets taller than this, even on a tall window. */
const MAX_LIST_PX = 320;
/** Room kept free between a list that opens upward and a ceiling element. */
const CEILING_GAP_PX = 8;
/**
 * Mark an element with this attribute to keep an upward list below it. The
 * dropdown uses the marked elements of its nearest ancestor that has any.
 */
export const DROPDOWN_CEILING_ATTR = 'data-dropdown-ceiling';

/**
 * The lowest bottom edge (viewport px) of the ceiling elements that sit fully
 * above `top`, or 0 when there is none.
 */
function ceilingAbove(el: HTMLElement, top: number): number {
  let scope = el.parentElement;
  while (scope) {
    const marked = scope.querySelectorAll(`[${DROPDOWN_CEILING_ATTR}]`);
    if (marked.length === 0) {
      scope = scope.parentElement;
      continue;
    }
    let ceiling = 0;
    marked.forEach(node => {
      const bottom = node.getBoundingClientRect().bottom;
      if (bottom <= top && bottom > ceiling) ceiling = bottom;
    });
    return ceiling;
  }
  return 0;
}

interface CustomDropdownProps {
  options: DropdownOption[];
  selectedValue: string | number | null;
  onSelect: (value: string | number) => void;
  placeholder?: string;
  disabled?: boolean;
  isLoading?: boolean;
  searchable?: boolean;
  className?: string;
  showIcons?: boolean;
}

const CustomDropdown: React.FC<CustomDropdownProps> = ({
  options,
  selectedValue,
  onSelect,
  placeholder = 'Select an option...',
  disabled = false,
  isLoading = false,
  searchable = false,
  className = '',
  showIcons = false,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [menuLayout, setMenuLayout] = useState({ openUp: false, listMaxHeight: 220 });
  const dropdownRef = useRef<HTMLDivElement>(null);
  const showSearch = searchable && options.length > 5;

  // Fit the open list into the window: open it below the button, or above it
  // when there is more room above, and limit its height to that room. An
  // upward list also stops below any ceiling element (DROPDOWN_CEILING_ATTR),
  // so it does not cut through a message. The options scroll inside the list.
  const measureMenu = useCallback(() => {
    const el = dropdownRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const extra = MENU_GAP_PX + VIEWPORT_MARGIN_PX + (showSearch ? SEARCH_BOX_PX : 0);
    const below = viewportHeight - rect.bottom - extra;
    const ceiling = ceilingAbove(el, rect.top);
    const above =
      rect.top -
      Math.max(extra, ceiling + CEILING_GAP_PX + MENU_GAP_PX + (showSearch ? SEARCH_BOX_PX : 0));
    const openUp = below < MAX_LIST_PX && above > below;
    const room = openUp ? above : below;
    setMenuLayout({
      openUp,
      listMaxHeight: Math.max(MIN_LIST_PX, Math.min(MAX_LIST_PX, Math.floor(room))),
    });
  }, [showSearch]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    measureMenu();
    window.addEventListener('resize', measureMenu);
    window.visualViewport?.addEventListener('resize', measureMenu);
    return () => {
      window.removeEventListener('resize', measureMenu);
      window.visualViewport?.removeEventListener('resize', measureMenu);
    };
  }, [isOpen, measureMenu]);

  // Filter options based on search term
  const filteredOptions = options.filter(option =>
    option.label.toLowerCase().includes(searchTerm.toLowerCase())
  );

  // Find selected option
  const selectedOption = options.find(option => option.value === selectedValue);

  // Close dropdown when clicking outside (capture so we run before overlay handlers)
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setSearchTerm('');
      }
    };

    document.addEventListener('mousedown', handleClickOutside, true);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside, true);
    };
  }, []);

  const toggleDropdown = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!disabled && !isLoading && options.length > 0) {
      setIsOpen(!isOpen);
      if (!isOpen) {
        setSearchTerm('');
      }
    }
  };

  const handleOptionSelect = (value: string | number, e?: React.MouseEvent) => {
    e?.stopPropagation();
    onSelect(value);
    setIsOpen(false);
    setSearchTerm('');
  };

  const getDisplayContent = () => {
    if (isLoading) {
      return (
        <div className={styles.loadingContent}>
          <div className={styles.spinner}></div>
          Loading...
        </div>
      );
    }

    if (selectedOption) {
      return (
        <div className={styles.selectedContent}>
          {showIcons && selectedOption.icon && (
            <span className={styles.optionIcon}>{selectedOption.icon}</span>
          )}
          <div className={styles.selectedText}>
            <span className={styles.selectedLabel}>{selectedOption.label}</span>
            {selectedOption.description && (
              <span className={styles.selectedDescription}>{selectedOption.description}</span>
            )}
          </div>
        </div>
      );
    }

    return <span className={styles.placeholder}>{placeholder}</span>;
  };

  return (
    <div
      className={`${styles.dropdownContainer} ${className}`}
      ref={dropdownRef}
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
    >
      <div
        className={`${styles.dropdownButton} ${isOpen ? styles.open : ''} ${
          !disabled && !isLoading && options.length > 0 ? styles.clickable : ''
        } ${disabled ? styles.disabled : ''}`}
        onClick={toggleDropdown}
      >
        {getDisplayContent()}
        {!isLoading && options.length > 0 && (
          <div className={`${styles.chevron} ${isOpen ? styles.chevronUp : ''}`}>▼</div>
        )}
      </div>

      {isOpen && !disabled && !isLoading && (
        <div className={`${styles.dropdown} ${menuLayout.openUp ? styles.dropdownUp : ''}`}>
          {showSearch && (
            <div className={styles.searchContainer}>
              <input
                type="text"
                className={styles.searchInput}
                placeholder="Search options..."
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                autoFocus
              />
            </div>
          )}

          <div className={styles.optionsContainer} style={{ maxHeight: menuLayout.listMaxHeight }}>
            {filteredOptions.length > 0 ? (
              filteredOptions.map(option => (
                <div
                  key={option.value}
                  className={`${styles.option} ${
                    option.value === selectedValue ? styles.selected : ''
                  }`}
                  onClick={e => handleOptionSelect(option.value, e)}
                >
                  {showIcons && option.icon && (
                    <span className={styles.optionIcon}>{option.icon}</span>
                  )}
                  <div className={styles.optionContent}>
                    <span className={styles.optionLabel}>{option.label}</span>
                    {option.description && (
                      <span className={styles.optionDescription}>{option.description}</span>
                    )}
                  </div>
                  {option.value === selectedValue && <span className={styles.checkmark}>✓</span>}
                </div>
              ))
            ) : (
              <div className={styles.noResults}>
                {searchTerm ? `No options found matching "${searchTerm}"` : 'No options available'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default CustomDropdown;
