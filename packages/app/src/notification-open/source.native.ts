import * as Notifications from "expo-notifications";
import type { NotificationOpenSource, NotificationTap } from "./source";
import { LOCAL_ALERT_MARKER } from "@/stay-connected/alert-marker";

function toTap(response: Notifications.NotificationResponse): NotificationTap {
  return {
    id: response.notification.request.identifier,
    data: response.notification.request.content.data,
  };
}

export function createNotificationOpenSource(): NotificationOpenSource {
  Notifications.setNotificationHandler({
    // Fork: alerts the stay-connected mode raises itself are meant to interrupt; Android may
    // still count the app as foreground while its service runs.
    handleNotification: async (notification) => {
      const local = notification.request.content.data?.[LOCAL_ALERT_MARKER] === true;
      return {
        shouldShowAlert: false,
        shouldShowBanner: local,
        shouldShowList: true,
        shouldPlaySound: local,
        shouldSetBadge: false,
      };
    },
  });
  return {
    subscribe(onTap) {
      const subscription = Notifications.addNotificationResponseReceivedListener((response) =>
        onTap(toTap(response)),
      );
      return () => subscription.remove();
    },
    async takeLaunchTap() {
      const response = await Notifications.getLastNotificationResponseAsync();
      return response ? toTap(response) : null;
    },
    acknowledge() {
      Notifications.clearLastNotificationResponse();
    },
  };
}
