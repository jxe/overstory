import SwiftUI

/// Small pictures for menus, which draw images but no other views.
@MainActor
enum StoryMenuPicture {
    static let size: CGFloat = 20

    struct Portrait: View {
        let photo: CGImage?
        let initials: String
        let tint: Color

        var body: some View {
            ZStack {
                Circle().fill(tint)
                if let photo { Image(decorative: photo, scale: 2).resizable().scaledToFill() }
                else { Text(initials).font(.system(size: size * 0.42, weight: .semibold)).foregroundStyle(.white) }
            }
            .frame(width: size, height: size)
            .clipShape(Circle())
        }
    }

    static func image(_ view: some View) -> Image? {
        let renderer = ImageRenderer(content: view)
        renderer.scale = 3
#if os(macOS)
        return renderer.nsImage.map { Image(nsImage: $0) }
#else
        return renderer.uiImage.map { Image(uiImage: $0) }
#endif
    }
}
