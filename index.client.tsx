import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addSettingsScreen({ id: "archive-purge", title: "Archive purge", icon: "Trash2", Component: SettingsScreen });
  const removeCommand = client.addCommandCenterItem({
    id: "open-settings",
    title: "Archive purge settings",
    icon: "Trash2",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("archive-purge");
    },
  });
  return () => {
    removeScreen();
    removeCommand();
  };
}
