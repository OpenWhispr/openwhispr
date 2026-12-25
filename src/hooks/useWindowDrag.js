import { useState, useEffect, useRef, useCallback } from "react";

export const useWindowDrag = () => {
  const [isDragging, setIsDragging] = useState(false);
  const draggingRef = useRef(false);

  const stopDrag = useCallback(() => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setIsDragging(false);
    window.electronAPI?.stopWindowDrag?.();
  }, []);

  const handleMouseDown = (e) => {
    if (e.button === 0) {
      draggingRef.current = true;
      setIsDragging(true);
      window.electronAPI?.startWindowDrag?.();
      e.preventDefault();
    }
  };

  const handleClick = (e) => {
    e.preventDefault();
  };

  useEffect(() => {
    document.addEventListener("mouseup", stopDrag);
    window.addEventListener("blur", stopDrag);

    return () => {
      document.removeEventListener("mouseup", stopDrag);
      window.removeEventListener("blur", stopDrag);
      stopDrag();
    };
  }, [stopDrag]);

  return {
    isDragging,
    handleMouseDown,
    handleMouseUp: stopDrag,
    handleClick,
  };
};
