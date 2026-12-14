#include <servers/bootstrap.h>
#include <mach/mach.h>
#include <sys/socket.h>
#include <arpa/inet.h>
#include <unistd.h>
#include <stdio.h>
#include <fcntl.h>
#include <errno.h>
#include <stdlib.h>
int main(int argc,char**argv) {
 char own[256]; snprintf(own,sizeof own,"org.chromium.Chromium.MachPortRendezvousServer.%d",getpid());
 mach_port_t port; kern_return_t own_result=bootstrap_check_in(bootstrap_port,own,&port);
 kern_return_t other_result=bootstrap_check_in(bootstrap_port,"org.chromium.Chromium.MachPortRendezvousServer.1",&port);
 int s=socket(AF_INET,SOCK_STREAM,0);struct sockaddr_in a={0};a.sin_family=AF_INET;a.sin_port=htons(atoi(argv[2]));inet_pton(AF_INET,"127.0.0.1",&a.sin_addr);int network=connect(s,(void*)&a,sizeof a);
 int network_error=errno; int file=open(argv[1],O_RDONLY); int file_error=errno; printf("%d %d %d %d %d %d\n",own_result,other_result,network,network_error,file,file_error);
 if(file>=0)close(file);close(s);return 0;
}
