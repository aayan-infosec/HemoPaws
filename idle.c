#include <stdio.h>
#include <string.h>
#include "idle.h"
static struct wl_seat *seat;
static struct ext_idle_notifier_v1 *notifier;
static void bind_global(void *data, struct wl_registry *r, uint32_t id,const char *name,uint32_t version){
 if (!strcmp(name,"wl_seat") && !seat) seat=wl_registry_bind(r,id,&wl_seat_interface,1);
 if (!strcmp(name,"ext_idle_notifier_v1")) notifier=wl_registry_bind(r,id,&ext_idle_notifier_v1_interface,1);
}
static void removed(void *data,struct wl_registry *r,uint32_t id){}
static void idle(void *data, struct ext_idle_notification_v1 *n){}
static void resumed(void *data, struct ext_idle_notification_v1 *n){putchar('1');fflush(stdout);}
int main(void){
 struct wl_display *d=wl_display_connect(NULL);
 if(!d)return 1;
 struct wl_registry *r=wl_display_get_registry(d);
 const struct wl_registry_listener registry={bind_global,removed};
 wl_registry_add_listener(r,&registry,NULL);
 wl_display_roundtrip(d);
 if(!seat||!notifier)return 2;
 struct ext_idle_notification_v1 *n=ext_idle_notifier_v1_get_idle_notification(notifier,40,seat);
 const struct ext_idle_notification_v1_listener events={idle,resumed};
 ext_idle_notification_v1_add_listener(n,&events,NULL);
 while(wl_display_dispatch(d)>=0){}
 return 0;
}
