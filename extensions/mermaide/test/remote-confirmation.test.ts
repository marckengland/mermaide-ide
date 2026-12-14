import { expect, it } from "vitest";
import { connectionReview } from "../src/remote/confirmation.ts";
it("makes a custom SSH configuration and daemon data directory explicit in connection approval", () => {
 const target={host:"build-host",workspace:"/srv/project",core:"/opt/core",server:"/opt/server"};
 const normal=connectionReview(target),custom=connectionReview({...target,sshConfig:"/workspace/custom-ssh.conf",dataDir:"/srv/alternate-state"});
 expect(custom).not.toBe(normal);
 for(const value of ["build-host","/srv/project","/opt/core","/opt/server","/workspace/custom-ssh.conf","/srv/alternate-state"])expect(custom).toContain(value);
 expect(custom).toContain("ProxyCommand");expect(custom).toContain("local");expect(custom).toContain("known-host");
});
