import { AppRegistry } from "react-native";
import { runStayConnectedTask } from "./index";

/** Must match PaseoStayConnectedService.TASK_NAME. */
const TASK_NAME = "PaseoStayConnected";

export function registerStayConnectedTask(): void {
  AppRegistry.registerHeadlessTask(TASK_NAME, () => runStayConnectedTask);
}
