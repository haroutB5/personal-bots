import { useContext } from "react";
import { Modal, type ModalProps } from "react-native";

import { LockCoveredContext } from "./lockCover";

/**
 * React Native's Modal, taken down while the app lock covers the app and back after the unlock.
 * A Modal is its own window, so hiding the views under the lock does not hide it: it stayed on
 * top of the lock screen and took taps (1.68.23). Every Modal in the app is this one.
 */
export function AppModal({ visible = true, ...props }: ModalProps) {
  const { covered } = useContext(LockCoveredContext);
  return <Modal {...props} visible={visible && !covered} />;
}
