class ClauditorMcp < Formula
  desc "MCP server for inspecting and messaging live Claude Code sessions"
  homepage "https://github.com/MayCXC/clauditor-mcp"
  version "0.1.1"
  license "BSD-3-Clause"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-arm64"
      sha256 "af0353135130d8a3079cf0d76d6189f97499c7145faa6b30d2da66497ca233c1"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-darwin-x64"
      sha256 "ac9f14a73ce882e816af5af8aa3b37f00204a532f092ec49c8151f34fc4d85a9"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-arm64"
      sha256 "f32ef35cb4077ee41d0d52b41b8c038e5c39792bceae391f87733665ab0dec86"
    else
      url "https://github.com/MayCXC/clauditor-mcp/releases/download/v#{version}/clauditor-mcp-linux-x64"
      sha256 "513b068448121a4c3aa82fb678eee340d0e4427cd2d9a69fc46b6dcaeb94b5ec"
    end
  end

  def install
    bin.install Dir["clauditor-mcp*"].first => "clauditor-mcp"
  end

  test do
    assert_match "clauditor-mcp", shell_output("#{bin}/clauditor-mcp --help")
  end
end
